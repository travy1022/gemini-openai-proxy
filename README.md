# Gemini OpenAI Proxy

Google Gemini API를 OpenAI 호환 Chat Completions API로 연결하는 Vercel 배포용 프록시입니다.

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Ftravy1022%2Fgemini-openai-proxy&project-name=gemini-openai-proxy&env=GEMINI_API_KEYS,PROXY_TOKEN)

## 1. Vercel에 배포

1. 위 Deploy with Vercel 버튼을 누릅니다.
2. GitHub와 Vercel 연결을 승인하고 프로젝트를 생성합니다.
3. 환경 변수 입력 단계에서 아래 두 값을 입력합니다.
4. Deploy를 누릅니다.

배포 후 프로젝트의 Domains에 표시된 주소를 사용합니다.

## 2. 환경 변수

### GEMINI_API_KEYS

Google AI Studio에서 발급한 Gemini API 키를 입력합니다. 여러 키를 입력할 때는 쉼표 또는 줄바꿈으로 구분합니다.

예시 형식: AIza...첫번째키,AIza...두번째키

### PROXY_TOKEN

OpenAI 호환 클라이언트가 프록시에 로그인할 때 사용할 임의의 긴 비밀번호를 입력합니다. Gemini API 키와는 다른 값입니다.

비밀 값은 GitHub 저장소에 커밋하지 마세요. Vercel의 Environment Variables에만 저장합니다.

## 3. OpenAI 호환 클라이언트 설정

- **Base URL:** https://YOUR-PROJECT.vercel.app/api/v1
- **API Key:** Vercel에 설정한 PROXY_TOKEN
- **Model:** /v1/models 응답에 표시되는 Gemini 모델 ID

지원 엔드포인트:
- GET /api/v1/models
- POST /api/v1/chat/completions
- stream: true 서버 전송 이벤트(SSE)

기본 텍스트 대화와 스트리밍을 지원합니다. 이미지 입력, 도구 호출(function/tool calling), OpenAI의 모든 옵션을 완전히 구현한 것은 아닙니다.

## 4. 키 장애 대응 동작

GEMINI_API_KEYS의 첫 번째 키가 기본 키이며 뒤의 키들은 대체 자격 증명으로 보관됩니다. 네트워크 오류 또는 Google 서버의 5xx 오류가 발생했을 때만 다음 키를 시도합니다.

HTTP 429 및 RESOURCE_EXHAUSTED는 다른 키로 재시도하지 않고 그대로 반환합니다. 이 프록시는 Google의 프로젝트별 사용량 제한을 우회하거나 늘리는 용도가 아닙니다. 같은 Google Cloud 프로젝트에 속한 API 키들은 프로젝트 사용량 제한을 공유합니다.

## 5. 리전과 실행 시간

기본 배포 리전은 일본 도쿄 hnd1입니다. 한국 리전으로 바꾸려면 vercel.json의 hnd1을 icn1로 변경하고 다시 배포합니다.

Vercel 함수는 요청이 있을 때 실행되는 서버리스 방식이며, 개인 PC가 켜져 있을 필요가 없습니다. 무료 플랜에는 사용량과 실행 시간 제한이 적용됩니다.

## 6. 간단한 확인

브라우저에서 https://YOUR-PROJECT.vercel.app/api/health 를 열어 status: ok가 표시되는지 확인합니다.

그다음 클라이언트의 Base URL과 Proxy API Key를 설정하고 모델 목록을 불러옵니다.

## 보안

- GEMINI_API_KEYS와 PROXY_TOKEN을 공개 저장소에 올리지 마세요.
- 프록시 주소와 Proxy API Key를 다른 사람에게 공유하지 마세요.
- Google Gemini API의 약관 및 사용량 제한을 준수하세요.
