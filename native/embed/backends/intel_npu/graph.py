"""Build-only OpenVINO IR templates. Runtime fills the named FP16 slots from its verified GGUF."""
from pathlib import Path
from tempfile import TemporaryDirectory
from xml.etree import ElementTree as ET
import sys
import numpy as np
import openvino as ov
import openvino.opset13 as op


def graph(n):
    weights = {}

    def weight(name, *shape):
        # Unique constants prevent the serializer from sharing distinct tensor offsets.
        slot = op.constant(np.full(shape, len(weights) + 1, np.float16))
        slot.set_friendly_name(name + '.weight')
        weights[slot.get_friendly_name()] = True
        return op.convert(slot, 'f32')

    def norm(x, name):
        return op.multiply(op.mvn(x, op.constant(np.array([-1], np.int64)), True, 1e-5, 'inside_sqrt'), weight(name, 384))

    def constant(a):
        return op.constant(np.asarray(a, dtype=np.float32))

    inputs = op.parameter([1, n, 384], np.float32, name='embedded')
    mask = op.parameter([1, 1, 1, n], np.float32, name='mask')
    x = norm(inputs, 'token_embd_norm')
    pos = np.arange(n)
    local = op.add(mask, constant(np.where(abs(pos[:, None] - pos) > 64, -10000, 0)))
    axis = op.constant(np.int64(-1))
    for layer in range(12):
        prefix = f'blk.{layer}.'
        swa = layer % 3 != 0
        angles = pos[:, None] * (160000. if swa else 150000.) ** (-np.arange(16) / 16)
        co, si = constant(np.cos(angles)), constant(np.sin(angles))

        def rope(z):
            lo, hi = op.split(z, axis, 2).outputs()
            return op.concat([op.subtract(op.multiply(lo, co), op.multiply(hi, si)),
                              op.add(op.multiply(hi, co), op.multiply(lo, si))], -1)

        def mat(a, key, rows, cols=384):
            return op.matmul(a, weight(prefix + key, rows, cols), False, True)

        a = x if layer == 0 else norm(x, prefix + 'attn_norm')
        q, k, v = [op.transpose(op.reshape(z, [1, n, 12, 32], False), [0, 2, 1, 3])
                   for z in op.split(mat(a, 'attn_qkv', 1152), axis, 3).outputs()]
        score = op.multiply(op.matmul(rope(q), rope(k), False, True), constant(32 ** -.5))
        z = op.matmul(op.softmax(op.add(score, local if swa else mask), -1), v, False, False)
        x = op.add(x, mat(op.reshape(op.transpose(z, [0, 2, 1, 3]), [1, n, 384], False), 'attn_output', 384))
        gate, value = op.split(mat(norm(x, prefix + 'ffn_norm'), 'ffn_up', 3072), axis, 2).outputs()
        x = op.add(x, mat(op.multiply(op.swish(gate), value), 'ffn_down', 384, 1536))
    cls = op.gather(x, [0], op.constant(np.int64(1)))
    return ov.Model([norm(cls, 'output_norm')], [inputs, mask]), weights


def emit(n, tmp, dest):
    model, slots = graph(n)
    xml = tmp / 'graph.xml'
    ov.serialize(model, xml)
    data = xml.with_suffix('.bin').read_bytes()
    stem = dest / str(n)
    xml.replace(stem.with_suffix('.xml'))
    with stem.with_suffix('.bin').open('wb') as out, stem.with_suffix('.map').open('w') as index:
        print(len(data), file=index)
        start = 0
        for offset, size, name in sorted((int(node.find('data').get('offset')), int(node.find('data').get('size')), node.get('name'))
                                         for node in ET.parse(stem.with_suffix('.xml')).iter('layer') if node.get('name') in slots):
            print(offset, size, name, file=index)
            out.write(data[start:offset])
            start = offset + size
            del slots[name]
        assert not slots
        out.write(data[start:])


if __name__ == '__main__':
    if not ov.__version__.startswith('2026.5.1-'):
        raise RuntimeError('Intel NPU staging requires OpenVINO 2026.5.1')
    with TemporaryDirectory(dir=sys.argv[1]) as tmp:
        emit(320, Path(tmp), Path(sys.argv[1]))
