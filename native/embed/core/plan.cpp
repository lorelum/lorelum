#include "plan.h"

#include <algorithm>
#include <numeric>

namespace lore_embed {

namespace {

StagePlan build_stage(
    const std::vector<int32_t> & lens,
    int32_t                      kv_cap,
    int32_t                      q_cap,
    int32_t                      tile_q) {
    StagePlan st;
    st.cu_kv.reserve(lens.size() + 1);
    st.cu_kv.push_back(0);

    int32_t q_counter = 0;
    for (size_t d = 0; d < lens.size(); ++d) {
        int32_t L   = lens[d];
        int32_t lkv = (kv_cap > 0) ? std::min(L, kv_cap) : L;
        int32_t lq  = (q_cap > 0)  ? std::min(lkv, q_cap) : lkv;
        int32_t kv_doc_start = st.cu_kv.back();
        int32_t q_doc_start  = q_counter;
        st.cu_kv.push_back(kv_doc_start + lkv);

        for (int32_t p = 0; p < lkv; ++p) {
            st.kv_local_pos.push_back(p);
            if (p < lq) {
                st.kv_to_q.push_back(q_counter);
                st.keep_indices.push_back(kv_doc_start + p);
                q_counter++;
            } else {
                st.kv_to_q.push_back(-1);
            }
        }
        for (int32_t ql0 = 0; ql0 < lq; ql0 += tile_q) {
            int32_t qlen = std::min(tile_q, lq - ql0);
            st.tile_info.push_back(static_cast<int32_t>(d));
            st.tile_info.push_back(q_doc_start + ql0);
            st.tile_info.push_back(ql0);
            st.tile_info.push_back(qlen);
        }
    }

    st.total_kv = st.cu_kv.back();
    st.total_q  = q_counter;
    st.n_tiles  = static_cast<int32_t>(st.tile_info.size() / 4);
    return st;
}

} // namespace

std::vector<VarlenBatchPlan> build_varlen_plans(
    const std::vector<std::vector<int32_t>> & tokenized_docs,
    int32_t                                   token_budget,
    int32_t                                   swa_half,
    int32_t                                   tile_q) {
    std::vector<int32_t> order(tokenized_docs.size());
    std::iota(order.begin(), order.end(), 0);
    // Group similar lengths together (descending keeps longest batches balanced first).
    std::sort(order.begin(), order.end(), [&](int32_t a, int32_t b) {
        return tokenized_docs[static_cast<size_t>(a)].size() >
               tokenized_docs[static_cast<size_t>(b)].size();
    });

    std::vector<VarlenBatchPlan> plans;
    std::vector<int32_t> cur_docs;
    int32_t cur_tokens = 0;

    auto flush = [&]() {
        if (cur_docs.empty()) return;
        VarlenBatchPlan p;
        p.doc_indices = cur_docs;
        p.doc_lengths.reserve(cur_docs.size());
        p.flat_tokens.reserve(static_cast<size_t>(cur_tokens));
        for (int32_t idx : cur_docs) {
            const auto & toks = tokenized_docs[static_cast<size_t>(idx)];
            p.doc_lengths.push_back(static_cast<int32_t>(toks.size()));
            p.flat_tokens.insert(p.flat_tokens.end(), toks.begin(), toks.end());
        }
        p.full = build_stage(p.doc_lengths, 0, 0, tile_q);
        p.l9   = build_stage(p.doc_lengths, 0, 2 * swa_half + 1, tile_q);
        p.l10  = build_stage(p.doc_lengths, 2 * swa_half + 1, swa_half + 1, tile_q);
        p.l11  = build_stage(p.doc_lengths, swa_half + 1, 1, tile_q);
        plans.push_back(std::move(p));
        cur_docs.clear();
        cur_tokens = 0;
    };

    for (int32_t idx : order) {
        int32_t len = static_cast<int32_t>(tokenized_docs[static_cast<size_t>(idx)].size());
        if (!cur_docs.empty() && cur_tokens + len > token_budget) {
            flush();
        }
        cur_docs.push_back(idx);
        cur_tokens += len;
    }
    flush();
    return plans;
}

} // namespace lore_embed
