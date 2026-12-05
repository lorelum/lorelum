type PeekHandler = (node: unknown, parent: unknown, state: MarkdownState, info: unknown) => string;

interface MarkdownHandler {
  (node: unknown, parent: unknown, state: MarkdownState, info: unknown): string;
  peek?: PeekHandler;
}

interface MarkdownNode {
  readonly type: string;
  readonly children?: readonly MarkdownNode[];
}

interface MarkdownState {
  readonly options: { readonly strong?: string; readonly emphasis?: string };
  readonly handlers: Record<string, MarkdownHandler>;
  containerFlow: (parent: MarkdownNode, info: unknown) => string;
  containerPhrasing: (parent: MarkdownNode, info: unknown) => string;
}

interface ToMarkdownExtension {
  handlers?: Record<string, MarkdownHandler>;
}

interface UnifiedProcessorLike {
  data: () => object;
}

// Inline phrasing node types matching `mdast-util-phrasing` (`html` is
// intentionally excluded because top-level raw HTML blocks are flow nodes).
const PHRASING_TYPES = new Set([
  "break",
  "delete",
  "emphasis",
  "footnoteReference",
  "image",
  "imageReference",
  "inlineCode",
  "link",
  "linkReference",
  "mdxJsxTextElement",
  "mdxTextExpression",
  "strong",
  "text",
]);

const DEFAULT_HANDLER_PEEKS: Readonly<Record<string, PeekHandler>> = {
  strong: (_node, _parent, state) => state.options.strong || "*",
  emphasis: (_node, _parent, state) => state.options.emphasis || "*",
  inlineCode: () => "`",
  linkReference: () => "[",
  image: () => "!",
  imageReference: () => "!",
  html: () => "<",
  delete: () => "~",
  footnoteReference: () => "[",
  mdxJsxFlowElement: () => "<",
  mdxJsxTextElement: () => "<",
};

/**
 * Restores `.peek` hooks dropped by Fumadocs's `defaultStringifier` wrapper.
 *
 * Without `.peek`, `mdast-util-to-markdown`'s `containerPhrasing` invokes the
 * full `strong`/`emphasis` handler just to inspect the next node's leading
 * character, leaking `state.attentionEncodeSurroundingInfo` onto the preceding
 * sibling and emitting broken entities like `&#x2A;*...**` and `` `/plugin&#x60; ``.
 */
export function remarkPreserveMarkdownPeek(this: UnifiedProcessorLike): void {
  const data = this.data() as Record<string, unknown>;
  const existing = data.toMarkdownExtensions;
  const extensions = Array.isArray(existing) ? (existing as ToMarkdownExtension[]) : [];
  if (!Array.isArray(existing)) {
    data.toMarkdownExtensions = extensions;
  }

  extensions.push({
    handlers: {
      root(node, _parent, state, info) {
        for (const [name, peek] of Object.entries(DEFAULT_HANDLER_PEEKS)) {
          const handler = state.handlers[name];
          if (handler && !handler.peek) {
            handler.peek = peek;
          }
        }

        const rootNode = node as MarkdownNode;
        const hasPhrasing =
          rootNode.children?.some((child) => PHRASING_TYPES.has(child.type)) ?? false;
        return hasPhrasing
          ? state.containerPhrasing(rootNode, info)
          : state.containerFlow(rootNode, info);
      },
    },
  });
}
