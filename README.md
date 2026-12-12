# Gemini OpenAI Proxy

Google Gemini Developer API를 OpenAI 호환 API 형태로 제공하는 Vercel 배포용 프록시입니다.

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Ftravy1022%2Fgemini-openai-proxy&project-name=gemini-openai-proxy&env=GEMINI_API_KEYS,PROXY_TOKEN)

## 1. Vercel 원클릭 배포

1. 위 **Deploy with Vercel** 버튼을 누릅니다.
2. Vercel에서 GitHub 연결을 승인하고 프로젝트를 만듭니다.
3. 환경 변수 두 개를 입력합니다.
4. Deploy를 누릅니다.

## 2. 필수 환경 변수

### GEMINI_API_KEYS

Google AI Studio에서 발급한 API 키를 쉼표 또는 줄바꿈으로 구분하여 입력합니다.

여러 키를 함께 등록할 수 있습니다. 각 실행 인스턴스 내부에서 라운드로빈 방식으로 선택됩니다. Vercel 서버리스 인스턴스 전체를 아우르는 전역 순서는 보장되지 않습니다. **쿼터가 추가되는 기능은 아닙니다.** Gemini API 쿼터는 키별이 아니라 Google Cloud 프로젝트 단위로 적용되므로 같은 프로젝트의 모든 키가 사용량을 공유합니다. 이 저장소는 429 / RESOURCE_EXHAUSTED 응답을 다른 키로 자동 재시도하지 않습니다.

키 풀에는 본인이 정당하게 관리하는 자격 증명만 등록하고, 여러 프로젝트를 하나의 앱처럼 묶어 문서화된 사용량 제한이나 요금을 피하는 용도로 사용하지 마세요. Google API 약관은 API 제한 우회를 금지하며, Google Cloud 약관은 여러 프로젝트를 단일 애플리케이션처럼 만들어 요금 또는 쿼터 제한을 피하는 사용을 제한합니다.

### PROXY_TOKEN

OpenAI 호환 클라이언트가 프록시에 접속할 때 사용하는 별도의 긴 비밀번호입니다. Gemini API 키를 입력하는 칸이 아닙니다.

## 3. OpenAI 호환 설정

- **Base URL:** `https://YOUR-PROJECT.vercel.app/api/v1`
- **API Key:** Vercel에 등록한 `PROXY_TOKEN`
- **Model:** `GET /v1/models`에서 조회되는 Gemini 모델 ID

지원 엔드포인트:

- `GET /v1/models`
- `POST /v1/chat/completions`
- `POST /v1/embeddings`
- `GET /health` (Vercel 경로: `/api/health`)

## 4. 지원하는 Chat Completions 기능

| 기능 | 지원 |
|---|---|
| 시스템 / 개발자 / 사용자 / 어시스턴트 메시지 | 지원 |
| 일반 텍스트 대화 및 대화 기록 | 지원 |
| 스트리밍 SSE | 지원 |
| 이미지 입력 (OpenAI image_url / input_image) | 지원 |
| PDF 및 파일 입력 (data URL 또는 허용 도메인의 HTTPS URL) | 지원 |
| 오디오 입력 블록 | 지원 |
| 함수 도구 / tool_calls / tool 응답 | 지원 |
| 레거시 functions / function_call | 지원 |
| tool_choice (auto / none / required / 특정 함수) | 지원 |
| JSON mode / JSON Schema 출력 | 지원 |
| temperature / top_p / top_k / seed / stop / max_tokens | 지원 |
| frequency_penalty / presence_penalty | 지원 모델에서 매핑 |
| n (1~8 후보) | 지원 모델에서 매핑 |
| Gemini thinking / safety / native tools | `google` 확장으로 전달 가능 |
| 이미지·오디오 출력 | Gemini가 반환하면 확장 필드로 전달 |
| 임베딩 | `/v1/embeddings` 지원 |

OpenAI와 Gemini는 서로 다른 API이므로 모든 OpenAI 전용 필드가 1:1로 대응하지는 않습니다. 예를 들어 OpenAI 전용 logit_bias, token-level logprobs, video_url 입력, 완전한 Realtime API, OpenAI 고유의 음성 전용 엔드포인트 등은 이 Chat Completions 어댑터에서 동일한 동작을 보장하지 않습니다. Gemini 모델이 지원하지 않는 매개변수·도구도 Google 측 오류를 반환할 수 있습니다.

### 이미지 / 파일 URL

data URL 형태의 Base64 이미지는 별도 설정 없이 사용할 수 있습니다. 원격 HTTPS 이미지/PDF/오디오 파일은 SSRF 방지를 위해 허용 호스트를 명시해야 합니다.

Vercel 환경 변수에 다음을 추가합니다.

- `REMOTE_IMAGE_DOMAINS`: `images.example.com,cdn.example.org`처럼 정확한 호스트명을 쉼표로 나열

원격 미디어 파일은 최대 20MB까지 처리합니다. Vercel 자체 요청 본문 크기 제한도 적용됩니다.

### Gemini 고유 기능 전달

OpenAI 클라이언트에서 추가 본문 필드로 `google` 객체를 전달할 수 있습니다. 예:

```json
{
  "google": {
    "generation_config": {
      "thinking_config": {
        "thinking_level": "high"
      }
    },
    "tools": [
      { "google_search": {} }
    ]
  }
}
```

지원되는 필드는 Gemini 모델과 Gemini API 버전에 따라 다릅니다.

## 5. 키 선택 및 쿼터 동작

각 실행 인스턴스에서 요청마다 등록된 키를 라운드로빈으로 선택합니다. 서버리스 인스턴스가 여러 개면 전역 순서는 보장되지 않습니다. 네트워크 장애 또는 Google 서버 5xx일 때만 같은 요청을 다음 키로 재시도합니다. 4xx, 특히 429 / RESOURCE_EXHAUSTED는 그대로 반환합니다.

같은 Google Cloud 프로젝트의 API 키들은 쿼터를 공유합니다. 이 키 풀은 자격 증명 관리·키 교체·동일 프로젝트 내 키 분배를 위한 것이며 쿼터 증가 수단이 아닙니다. 프로젝트별 사용량 제한은 프로젝트 단위로 적용됩니다.

Google API 약관은 문서화된 API 제한을 우회하는 것을 금지합니다. 여러 프로젝트의 한도를 하나의 단일 앱에 합산해 제한을 넘기려는 목적의 운영은 약관 위반 소지가 있으므로 이 프로젝트는 429 응답을 다른 키로 우회 재시도하지 않습니다.

## 6. Gemini API 약관 및 데이터 유의사항

Gemini API 추가 약관(2026년 3월 23일 시행)은 API 이용자에게 만 18세 이상을 요구하고, Google AI Studio와 Gemini API를 Google AI 모델을 활용하는 개발자의 전문적·사업적 목적에 사용하도록 규정합니다. 일반 소비자용 서비스로 사용하는 경우에는 현재 약관을 먼저 확인하세요.

무료 미사용량(Unpaid Services)을 이용하면 입력 프롬프트와 생성 결과가 Google 제품·모델의 제공·개선·개발에 사용될 수 있고, 품질 검토를 위해 사람이 검토할 수도 있습니다. 민감한 개인정보, 비밀자료, 기밀 프롬프트를 무료 사용량에 보내지 마세요. 유료 서비스와 데이터 처리 조건은 다릅니다.


요청마다 등록된 키를 라운드로빈으로 선택합니다. 네트워크 장애 또는 Google 서버 5xx일 때만 같은 요청을 다음 키로 재시도합니다. 4xx, 특히 429 / RESOURCE_EXHAUSTED는 그대로 반환합니다.

같은 Google Cloud 프로젝트의 API 키들은 쿼터를 공유합니다. 이 키 풀은 자격 증명 관리·키 교체·동일 프로젝트 내 키 분배를 위한 것이며 쿼터 증가 수단이 아닙니다.

## 7. 리전과 Vercel 실행 제한

기본 리전은 도쿄 `hnd1`입니다. 한국 리전을 사용하려면 `vercel.json`의 `hnd1`을 `icn1`로 바꾸고 재배포합니다.

이 프로젝트는 Vercel 서버리스 함수입니다. 개인 PC를 켜 둘 필요는 없지만, 요청이 없을 때 프로세스가 상시 실행되는 VPS와는 다릅니다. Vercel Hobby에는 월간 사용량, 실행시간, 요청 크기 등의 제한이 있습니다.

## 8. 확인

배포 후 브라우저에서 `https://YOUR-PROJECT.vercel.app/api/health`를 엽니다. `{"status":"ok"}`가 표시되면 함수가 실행된 것입니다.

그다음 클라이언트에서 모델 목록을 불러오고 Chat Completions 요청을 테스트합니다.

## 보안

- Gemini 키와 `PROXY_TOKEN`은 GitHub에 올리지 마세요.
- `PROXY_TOKEN`을 타인과 공유하지 마세요.
- 공개 저장소에서 코드를 복제해 배포해도 실제 API 키는 Vercel 환경 변수에만 보관해야 합니다.

## Shared quota scheduler (free Upstash Redis)

For one model quota shared across all Vercel serverless instances, create a Redis database at https://console.upstash.com/.

1. Choose the Free plan and Tokyo (ap-northeast-1). This Vercel project currently uses Tokyo (hnd1), keeping the Redis request in the same region.
2. Copy the database REST URL and REST Token.
3. Add them to Vercel Environment Variables as UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN, then redeploy.

Upstash Free currently includes 250 MB data, 500,000 commands/month, and 10 GB monthly bandwidth. Without both Redis variables the proxy falls back to per-instance memory limits, which cannot coordinate all Vercel instances.

## Per-model safety budgets

The proxy uses the RPM / TPM / RPD values supplied from AI Studio without an additional blanket 20% reduction. For example, Gemini 3.8 Flash is limited internally to the configured 5 RPM / 250,000 TPM / 20 RPD. This headroom accounts for token-estimation error and dashboard reporting delay; it does not increase Google's actual quota.

Daily request counts use Google's Pacific-time date. The dashboard snapshot shared on 2026-12-12 KST is initialized as 7 requests for Gemini 3.8 Flash on 2026-12-11 Pacific only. To override a daily snapshot, set GEMINI_RPD_BASELINE_DATE and GEMINI_RPD_BASELINE, for example: GEMINI_RPD_BASELINE_DATE=2026-12-11 and GEMINI_RPD_BASELINE={"gemini-3.8-flash":7}.

## Translation latency settings

MangaYomi Glitch's OpenAI-compatible translator sends a non-streaming chat completion request (`messages` + `max_tokens`) and waits for the complete JSON response. The proxy therefore cannot make that client show partial text unless the client itself requests streaming.

### Fast translation model routing

By default, requests that ask for `gemini-3.8-flash` are routed to `gemini-3.1-flash-lite` when the client has not supplied its own Google thinking configuration. The Lite model is designed for low-latency workloads and uses `MINIMAL` thinking by default. This deliberately trades some reasoning depth and translation nuance for faster responses.

- Set `GEMINI_FAST_TRANSLATION=off` to keep the model selected by the client.
- Set `GEMINI_FAST_TRANSLATION_MODEL=gemini-3.5-flash-lite` to use the newer Lite model for a quality/speed balance.
- The default target is `gemini-3.1-flash-lite`, documented by Google as the lowest-latency general Gemini model.
- Explicit client-supplied `google.generation_config.thinking_config` settings are preserved and bypass automatic model routing.
- `GEMINI_DEFAULT_THINKING=off` disables the wrapper's routing and thinking defaults together.

The proxy writes non-sensitive timing diagnostics to Vercel Function Logs with the `[gemini-proxy-metrics]` prefix. `preparation_ms` measures proxy request conversion, `quota_wait_ms` measures local/shared quota queueing, and `gemini_response_wait_ms` measures the time until Gemini returns response headers for non-streaming generation. The `fast_translation_model_routed` event confirms whether a request was switched to a Lite model. Streaming calls additionally record `first_token_ms` and `stream_body_ms`. Prompt text and API keys are never included in these diagnostic records.

Set `GEMINI_REQUEST_TIMEOUT_MS` to change the upstream request deadline (default 120000 ms; allowed range 10000–240000 ms). This is a failure deadline, not an artificial delay.

The Vercel function region is set to Seoul (`icn1`) to reduce client-to-proxy network distance for users in Korea.


### Quota estimation note

`max_tokens` / `max_output_tokens` is treated as a hard ceiling, not as the expected output for every translation. The proxy estimates output usage from prompt size and caps it at the requested maximum. This remains an estimate; monitor Google's actual quota dashboard and Vercel function metrics.
