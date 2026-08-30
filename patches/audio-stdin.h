#pragma once

// stdin PCM 입력 소스 (meeting-app PLAN.md §4-0 후보 B-1)
//
// audio_async(SDL 캡처)와 같은 의미를 갖되 입력을 stdin에서 받는다.
//   - 별도 스레드가 stdin을 계속 읽어 링 버퍼에 넣는다 (SDL 콜백과 같은 역할)
//   - get(ms, v) 는 "마지막 ms 밀리초"를 준다. clear() 이후에는 새로 들어온 만큼만 준다
//   - 메인 루프가 느려도 reader 스레드는 계속 비우므로 파이프가 막히지 않는다
//     (링 버퍼에서 오래된 샘플이 덮이는 것은 마이크 입력과 동일한 동작이다)
//
// 입력 형식: 32-bit float little-endian, mono, 16kHz (WHISPER_SAMPLE_RATE)

#include <atomic>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <mutex>
#include <thread>
#include <vector>

class audio_stdin {
public:
    audio_stdin(int len_ms) : m_len_ms(len_ms) {}

    ~audio_stdin() {
        m_running = false;
        if (m_thread.joinable()) {
            m_thread.join();
        }
    }

    bool init(int sample_rate) {
        m_sample_rate = sample_rate;
        m_audio.resize((sample_rate * m_len_ms) / 1000);
        return true;
    }

    bool resume() {
        if (m_running) {
            return true;
        }
        m_running = true;
        m_thread  = std::thread(&audio_stdin::reader, this);
        return true;
    }

    bool pause() {
        m_running = false;
        return true;
    }

    bool clear() {
        std::lock_guard<std::mutex> lock(m_mutex);
        m_audio_pos = 0;
        m_audio_len = 0;
        return true;
    }

    // audio_async::get 과 같은 의미.
    // end_sample 은 "이 시점까지 스트림에서 읽어들인 누적 샘플 수"다 (락 안에서 스냅샷).
    void get(int ms, std::vector<float> & result, uint64_t * end_sample = nullptr) {
        result.clear();

        std::lock_guard<std::mutex> lock(m_mutex);

        if (ms <= 0) {
            ms = m_len_ms;
        }

        size_t n_samples = (size_t)(m_sample_rate * ms) / 1000;
        if (n_samples > m_audio_len) {
            n_samples = m_audio_len;
        }

        result.resize(n_samples);

        int64_t s0 = (int64_t) m_audio_pos - (int64_t) n_samples;
        if (s0 < 0) {
            s0 += m_audio.size();
        }

        if ((size_t) s0 + n_samples > m_audio.size()) {
            const size_t n0 = m_audio.size() - s0;
            memcpy(result.data(), &m_audio[s0], n0 * sizeof(float));
            memcpy(&result[n0], &m_audio[0], (n_samples - n0) * sizeof(float));
        } else {
            memcpy(result.data(), &m_audio[s0], n_samples * sizeof(float));
        }

        if (end_sample) {
            *end_sample = m_total_in;
        }
    }

    uint64_t total_in() const { return m_total_in.load(); }

    // stdin 이 닫혔고 버퍼도 비었으면 더 나올 것이 없다
    bool eof() const { return m_eof.load(); }
    bool drained() const {
        std::lock_guard<std::mutex> lock(m_mutex_const());
        return m_eof.load() && m_audio_len == 0;
    }

private:
    std::mutex & m_mutex_const() const { return const_cast<audio_stdin *>(this)->m_mutex; }

    void reader() {
        std::vector<float> buf(4096);
        while (m_running) {
            const size_t n = fread(buf.data(), sizeof(float), buf.size(), stdin);
            if (n == 0) {
                if (feof(stdin) || ferror(stdin)) {
                    m_eof = true;
                    break;
                }
                continue;
            }
            push(buf.data(), n);
        }
    }

    // audio_async::callback 과 동일한 링 버퍼 갱신
    void push(const float * data, size_t n_samples) {
        std::lock_guard<std::mutex> lock(m_mutex);

        if (n_samples > m_audio.size()) {
            data += (n_samples - m_audio.size());
            n_samples = m_audio.size();
        }

        if (m_audio_pos + n_samples > m_audio.size()) {
            const size_t n0 = m_audio.size() - m_audio_pos;
            memcpy(&m_audio[m_audio_pos], data, n0 * sizeof(float));
            memcpy(&m_audio[0], data + n0, (n_samples - n0) * sizeof(float));
        } else {
            memcpy(&m_audio[m_audio_pos], data, n_samples * sizeof(float));
        }

        m_audio_pos = (m_audio_pos + n_samples) % m_audio.size();
        m_audio_len = std::min(m_audio_len + n_samples, m_audio.size());
        m_total_in += n_samples;
    }

    int m_len_ms      = 0;
    int m_sample_rate = 0;

    std::atomic_bool m_running{false};
    std::atomic_bool m_eof{false};
    std::atomic<uint64_t> m_total_in{0};

    std::mutex   m_mutex;
    std::thread  m_thread;

    std::vector<float> m_audio;
    size_t m_audio_pos = 0;
    size_t m_audio_len = 0;
};
