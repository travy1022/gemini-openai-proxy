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

- **Base URL:** \`https://YOUR-PROJECT.vercel.app/api/v1\`
- **API Key:** Vercel에 등록한 \`PROXY_TOKEN\`
- **Model:** \`GET /v1/models\`에서 조회되는 Gemini 모델 ID

지원 엔드포인트:

- \`GET /v1/models\`
- \`POST /v1/chat/completions\`
- \`POST /v1/embeddings\`
- \`GET /health\` (Vercel 경로: \`/api/health\`)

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
| Gemini thinking / safety / native tools | \`google\` 확장으로 전달 가능 |
| 이미지·오디오 출력 | Gemini가 반환하면 확장 필드로 전달 |
| 임베딩 | \`/v1/embeddings\` 지원 |

OpenAI와 Gemini는 서로 다른 API이므로 모든 OpenAI 전용 필드가 1:1로 대응하지는 않습니다. 예를 들어 OpenAI 전용 logit_bias, token-level logprobs, video_url 입력, 완전한 Realtime API, OpenAI 고유의 음성 전용 엔드포인트 등은 이 Chat Completions 어댑터에서 동일한 동작을 보장하지 않습니다. Gemini 모델이 지원하지 않는 매개변수·도구도 Google 측 오류를 반환할 수 있습니다.

### 이미지 / 파일 URL

data URL 형태의 Base64 이미지는 별도 설정 없이 사용할 수 있습니다. 원격 HTTPS 이미지/PDF/오디오 파일은 SSRF 방지를 위해 허용 호스트를 명시해야 합니다.

Vercel 환경 변수에 다음을 추가합니다.

- \`REMOTE_IMAGE_DOMAINS\`: \`images.example.com,cdn.example.org\`처럼 정확한 호스트명을 쉼표로 나열

원격 미디어 파일은 최대 20MB까지 처리합니다. Vercel 자체 요청 본문 크기 제한도 적용됩니다.

### Gemini 고유 기능 전달

OpenAI 클라이언트에서 추가 본문 필드로 \`google\` 객체를 전달할 수 있습니다. 예:

\`\`\`json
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
\`\`\`

지원되는 필드는 Gemini 모델과 Gemini API 버전에 따라 다릅니다.

## 5. 키 선택 및 쿼터 동작

각 실행 인스턴스에서 요청마다 등록된 키를 라운드로빈으로 선택합니다. 서버리스 인스턴스가 여러 개면 전역 순서는 보장되지 않습니다. 네트워크 장애 또는 Google 서버 5xx일 때만 같은 요청을 다음 키로 재시도합니다. 4xx, 특히 429 / RESOURCE_EXHAUSTED는 그대로 반환합니다.

같은 Google Cloud 프로젝트의 API 키들은 쿼터를 공유합니다. 이 키 풀은 자격 증명 관리·키 교체·동일 프로젝트 내 키 분배를 위한 것이며 쿼터 증가 수단이 아닙니다. 프로젝트별 사용량 제한은 프로젝트 단위로 적용됩니다.

Google API 약관은 문서화된 API 제한을 우회하는 것을 금지합니다. 여러 프로젝트의 한도를 하나의 단일 앱에 합산해 제한을 넘기려는 목적의 운영은 약관 위반 소지가 있으므로 이 프로젝트는 429 응답을 다른 키로 우회 재시도하지 않습니다.

## 6. Gemini API 약관 및 데이터 유의사항

Gemini API 추가 약관(2026년 3월 23일 시행)은 API 이용자에게 만 18세 이상을 요구하고, Google AI Studio와 Gemini API를 Google AI 모델을 활용하는 개발자의 전문적·사업적 목적에 사용하도록 규정합니다. 일반 소비자용 서비스로 사용하는 경우에는 현재 약관을 먼저 확인하세요.

무료 미사용량(Unpaid Services)을 이용하면 입력 프롬프트와 생성 결과가 Google 제품·모델의 제공·개선·개발에 사용될 수 있고, 품질 검토를 위해 사람이 검토할 수도 있습니다. 민감한 개인정보, 비밀자료, 기밀 프롬프트를 무료 사용량에 보내지 마세요. 유료 서비스와 데이터 처리 조건은 다릅니다.

## 7. 리전과 Vercel 실행 제한

기본 리전은 서울 \`icn1\`입니다. 다른 지역에서 사용할 경우 \`vercel.json\`의 \`icn1\`을 해당 리전으로 바꾸고 재배포합니다.

이 프로젝트는 Vercel 서버리스 함수입니다. 개인 PC를 켜 둘 필요는 없지만, 요청이 없을 때 프로세스가 상시 실행되는 VPS와는 다릅니다. Vercel Hobby에는 월간 사용량, 실행시간, 요청 크기 등의 제한이 있습니다.

## 8. 확인

배포 후 브라우저에서 \`https://YOUR-PROJECT.vercel.app/api/health\`를 엽니다. \`{"status":"ok"}\`가 표시되면 함수가 실행된 것입니다.

그다음 클라이언트에서 모델 목록을 불러오고 Chat Completions 요청을 테스트합니다.

## 보안

- Gemini 키와 \`PROXY_TOKEN\`은 GitHub에 올리지 마세요.
- \`PROXY_TOKEN\`을 타인과 공유하지 마세요.
- 공개 저장소에서 코드를 복제해 배포해도 실제 API 키는 Vercel 환경 변수에만 보관해야 합니다.

## Shared quota scheduler (free Upstash Redis)

For one model quota shared across all Vercel serverless instances, create a Redis database at https://console.upstash.com/.

1. Choose the Free plan and Tokyo (ap-northeast-1). This Vercel project currently uses Seoul (icn1), keeping network latency within Korea.
2. Copy the database REST URL and REST Token.
3. Add them to Vercel Environment Variables as UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN, then redeploy.

Upstash Free currently includes 250 MB data, 500,000 commands/month, and 10 GB monthly bandwidth. The proxy-side quota scheduler is enabled by default. When both Redis variables are configured, requests share one atomic project-wide schedule across Vercel instances; without them, each instance keeps its own in-memory counters and cannot guarantee a global limit. Set `GEMINI_PROXY_QUOTA_LIMITER=off` to disable the scheduler.

## Rate-limit handling

The proxy-side RPM / TPM / RPD scheduler is enabled by default. Its model table is based on the AI Studio quota snapshot supplied for this deployment, with columns interpreted as RPM, TPM, RPD. In particular, Gemini 3.6 Flash, Gemini 3.8 Flash, Gemini 3 Flash, Gemini 4 Hydrogen, and Gemini Robotics ER 2 Preview use 5 RPM / 250,000 TPM / 20 RPD; Gemini 3.5 Flash-Lite and Gemini 3.1 Flash-Lite use 15 RPM / 250,000 TPM / 500 RPD. TTS models use their separate 3 RPM / 10,000 TPM / 10 RPD table entries.

The scheduler reserves quota once per logical request, not once per API-key attempt. A retry to another configured key after a network error or Google 5xx therefore does not consume another proxy-side RPM/RPD reservation. A Google 429 is returned directly and is not retried with another key: API keys in the same Google Cloud project share the project's quota, so key rotation does not create additional quota.

The scheduler queues requests when the configured RPM or TPM window is full. It waits up to 120 seconds for a slot before returning the explicit proxy error `proxy_rate_limit_queue_full`. A daily cap returns `proxy_daily_budget_reached`. These are proxy-side decisions; a genuine Google 429 / `RESOURCE_EXHAUSTED` remains a separate upstream response. Logs use the `proxy_quota_blocked` event for local scheduler blocks and `chat_upstream_error` for Google responses.

Set `GEMINI_PROXY_QUOTA_LIMITER=off` only to disable the local scheduler and rely on Google's upstream enforcement alone. Do not enable this option merely to rotate API keys; keys in the same project share quota.

### Shared quota across Vercel instances

For accurate project-wide RPM/TPM/RPD scheduling across multiple Vercel serverless instances, configure `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`. When both are present, the scheduler uses an atomic Redis reservation shared by instances. Without them, it falls back to per-instance memory counters; per-instance state cannot guarantee one global project-wide limit under serverless scaling.

`GEMINI_RPD_BASELINE_DATE` and `GEMINI_RPD_BASELINE` can initialize a known pre-existing daily usage count. They default to zero; only set them when the initial daily consumption is visible and known in AI Studio. The previous hard-coded Gemini 3.8 Flash baseline has been removed. The default Redis namespace is migrated from `default-project` to `ai-studio-2026-12-12` so older stored counters do not contaminate the supplied zero-usage snapshot.

When an upstream Google error occurs, Vercel Function Logs record the model, HTTP status, provider error status/code, safe provider detail types, Retry-After header, and proxy queue wait. Prompt content and API keys are never logged.

## Translation latency settings

The proxy always preserves the model ID selected by the client. If the client selects \`gemini-3.8-flash\`, the upstream Gemini request also uses \`gemini-3.8-flash\`. The proxy does not silently route requests to Flash-Lite or any other model.

For supported model IDs, the wrapper applies a conservative default thinking level only when the client did not supply a Google thinking configuration. Gemini 3.8 Flash uses \`LOW\`; Flash-Lite models use \`MINIMAL\`. An explicit client value always takes precedence.

- Set \`GEMINI_DEFAULT_THINKING=off\` to disable wrapper defaults entirely.
- Set \`GEMINI_DEFAULT_THINKING_LEVEL=LOW\` to force LOW for mapped models.
- Do not set a global thinking level unless it is supported by every model you use.

The proxy writes non-sensitive timing diagnostics to Vercel Function Logs with the \`[gemini-proxy-metrics]\` prefix. \`preparation_ms\` measures request conversion, \`quota_wait_ms\` measures local/shared quota queueing, and \`gemini_response_wait_ms\` measures the time until Gemini returns response headers for non-streaming generation. Streaming calls additionally record \`first_token_ms\` and \`stream_body_ms\`. Prompt text and API keys are never included in these diagnostic records.

Set \`GEMINI_REQUEST_TIMEOUT_MS\` to change the upstream request deadline (default 120000 ms; allowed range 10000–240000 ms). This is a failure deadline, not an artificial delay.

### Quota estimation note

\`max_tokens\` / \`max_output_tokens\` is treated as a hard ceiling, not as the expected output for every translation. The proxy estimates output usage from prompt size and caps it at the requested maximum. This remains an estimate; monitor Google's actual quota dashboard and Vercel function metrics.
