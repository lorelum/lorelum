#pragma once

#include <cstdint>
#include <vector>

namespace lore_embed {

/* One stage of unpadded varlen execution with Backward SWA-CLS dead-token pruning. */
struct StagePlan {
    int32_t total_kv = 0;
    int32_t total_q  = 0;
    int32_t n_tiles  = 0;

    std::vector<int32_t> cu_kv;         /* [n_docs + 1] cumulative kv offsets */
    std::vector<int32_t> kv_local_pos;  /* [total_kv] per-doc local position 0..L_kv-1 */
    std::vector<int32_t> kv_to_q;       /* [total_kv] maps kv idx -> q idx, or -1 if pruned */
    std::vector<int32_t> keep_indices;  /* [total_q] maps q idx -> kv idx for residual skip */
    /* Metal 32-query tiles: 4 ints per tile = (doc_id, q_global_start, q_local_start, q_tile_len) */
    std::vector<int32_t> tile_info;
};

struct VarlenBatchPlan {
    std::vector<int32_t> doc_indices;   /* original caller indices in this sub-batch */
    std::vector<int32_t> doc_lengths;   /* token length of each doc in this sub-batch */
    std::vector<int32_t> flat_tokens;   /* [total_tokens] concatenated unpadded token IDs */

    StagePlan full; /* layers 0..8 */
    StagePlan l9;   /* layer 9  (Global): kv=L, q=min(L, 2*swa_half+1) */
    StagePlan l10;  /* layer 10 (SWA):    kv=min(L, 2*swa_half+1), q=min(L, swa_half+1) */
    StagePlan l11;  /* layer 11 (SWA):    kv=min(L, swa_half+1), q=1 (CLS token 0) */
};

/* Pack variable-length tokenized documents into token-budgeted unpadded Varlen batches. */
std::vector<VarlenBatchPlan> build_varlen_plans(
    const std::vector<std::vector<int32_t>> & tokenized_docs,
    int32_t                                   token_budget,
    int32_t                                   swa_half,
    int32_t                                   tile_q = 32);

} // namespace lore_embed
