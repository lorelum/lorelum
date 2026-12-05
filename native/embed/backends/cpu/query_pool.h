#pragma once

#include <algorithm>
#include <atomic>
#include <condition_variable>
#include <cstdint>
#include <mutex>
#include <thread>
#include <vector>

#if defined(__APPLE__)
#include <pthread/qos.h>
#endif

namespace lore_embed::cpu {

// Low-latency P-core thread pool for sub-millisecond short queries.
// Sleeps on a condition_variable when idle (0% idle CPU); spins briefly between layers of one query.
class QueryPool {
public:
    explicit QueryPool(int n_threads = 4) : n_threads_(std::max(1, n_threads)) {
        workers_.reserve(static_cast<size_t>(n_threads_ - 1));
        for (int i = 1; i < n_threads_; ++i) {
            workers_.emplace_back([this, i]() { worker_loop(i); });
        }
    }

    ~QueryPool() {
        {
            std::lock_guard<std::mutex> lk(mu_);
            stop_ = true;
            gen_.fetch_add(1, std::memory_order_release);
        }
        cv_.notify_all();
        for (auto & t : workers_) {
            if (t.joinable()) t.join();
        }
    }

    QueryPool(const QueryPool &) = delete;
    QueryPool & operator=(const QueryPool &) = delete;

    void begin_query() { active_query_.store(true, std::memory_order_release); }
    void end_query()   { active_query_.store(false, std::memory_order_release); }

    template <typename Fn>
    void parallel_for(Fn && fn) {
        if (n_threads_ <= 1) {
            fn(0);
            return;
        }
        fn_ptr_ = &fn;
        fn_invoke_ = [](void * p, int tid) { (*static_cast<Fn *>(p))(tid); };
        remaining_.store(n_threads_ - 1, std::memory_order_release);
        uint64_t next_gen = gen_.load(std::memory_order_relaxed) + 1;
        gen_.store(next_gen, std::memory_order_release);
        if (awake_workers_.load(std::memory_order_seq_cst) < n_threads_ - 1) {
            std::lock_guard<std::mutex> lk(mu_);
            cv_.notify_all();
        }
        fn(0);
        while (remaining_.load(std::memory_order_acquire) > 0) {
#if defined(__aarch64__)
            __asm__ __volatile__("yield");
#endif
        }
    }

    int num_threads() const { return n_threads_; }

private:
    void worker_loop(int tid) {
#if defined(__APPLE__)
        pthread_set_qos_class_self_np(QOS_CLASS_USER_INTERACTIVE, 0);
#endif
        uint64_t seen = 0;
        while (true) {
            uint64_t g = gen_.load(std::memory_order_acquire);
            if (g == seen) {
                if (active_query_.load(std::memory_order_acquire)) {
                    awake_workers_.fetch_add(1, std::memory_order_seq_cst);
                    for (int spin = 0; spin < 400000; ++spin) {
                        g = gen_.load(std::memory_order_acquire);
                        if (g != seen || !active_query_.load(std::memory_order_relaxed)) break;
#if defined(__aarch64__)
                        __asm__ __volatile__("yield");
#endif
                    }
                    awake_workers_.fetch_sub(1, std::memory_order_seq_cst);
                    g = gen_.load(std::memory_order_acquire);
                }
                if (g == seen) {
                    std::unique_lock<std::mutex> lk(mu_);
                    cv_.wait(lk, [&]() { return stop_ || gen_.load(std::memory_order_acquire) != seen; });
                    if (stop_) return;
                    g = gen_.load(std::memory_order_acquire);
                }
            }
            if (stop_) return;
            seen = g;
            fn_invoke_(fn_ptr_, tid);
            remaining_.fetch_sub(1, std::memory_order_release);
        }
    }

    int                      n_threads_;
    std::vector<std::thread> workers_;
    std::mutex               mu_;
    std::condition_variable  cv_;
    bool                     stop_ = false;
    std::atomic<uint64_t>    gen_{0};
    std::atomic<int>         remaining_{0};
    std::atomic<bool>        active_query_{false};
    std::atomic<int>         awake_workers_{0};
    void *                   fn_ptr_ = nullptr;
    void (*fn_invoke_)(void *, int) = nullptr;
};

} // namespace lore_embed::cpu
