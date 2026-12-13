package com.lia.core.web;

import static org.hamcrest.Matchers.not;
import static org.hamcrest.Matchers.containsString;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.delete;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import java.util.Map;

import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

import com.anthropic.core.JsonValue;
import com.anthropic.core.http.Headers;
import com.anthropic.errors.AnthropicIoException;
import com.anthropic.errors.InternalServerException;
import com.anthropic.errors.RateLimitException;
import com.anthropic.errors.UnauthorizedException;
import com.lia.core.domain.InvalidInputException;
import com.lia.core.feature.analysis.usage.AnonymousLimitException;

class ApiExceptionHandlerTest {

    @RestController
    static class StubController {
        @GetMapping("/api/v1/invalid")
        void invalid() {
            throw new InvalidInputException("limit 은 1~50 입니다.");
        }

        @GetMapping("/api/v1/bug")
        void bug() {
            throw new IllegalArgumentException("내부 불변식 위반: secret-detail");
        }

        @GetMapping("/api/v1/no-session")
        void noSession() {
            throw new ResponseStatusException(HttpStatus.UNAUTHORIZED, "세션에 계정이 없습니다.");
        }

        @GetMapping("/api/v1/typed")
        int typed(@RequestParam int limit) {
            return limit;
        }

        @PostMapping("/api/v1/analyses")
        void analyses() {
            throw new AnonymousLimitException("오늘은 마감");
        }

        @PostMapping("/api/v1/model-rate-limited")
        void modelRateLimited() {
            throw RateLimitException.builder()
                    .headers(Headers.builder().build())
                    .body(JsonValue.from(Map.of()))
                    .build();
        }

        @PostMapping("/api/v1/model-overloaded")
        void modelOverloaded() {
            throw InternalServerException.builder()
                    .statusCode(529)
                    .headers(Headers.builder().build())
                    .body(JsonValue.from(Map.of()))
                    .build();
        }

        @PostMapping("/api/v1/model-timeout")
        void modelTimeout() {
            throw new AnthropicIoException("secret-io-detail");
        }

        @PostMapping("/api/v1/model-unauthorized")
        void modelUnauthorized() {
            throw UnauthorizedException.builder()
                    .headers(Headers.builder().build())
                    .body(JsonValue.from(Map.of()))
                    .build();
        }

        @PostMapping("/api/v1/body")
        Map<String, Object> body(@RequestBody Map<String, Object> body) {
            return body;
        }
    }

    private final MockMvc mvc = MockMvcBuilders.standaloneSetup(new StubController())
            .setControllerAdvice(new ApiExceptionHandler())
            .build();

    @Test
    @DisplayName("클라이언트 입력 오류 → 400 문제 상세, 메시지는 detail 로")
    void 입력오류_400() throws Exception {
        mvc.perform(get("/api/v1/invalid"))
                .andExpect(status().isBadRequest())
                .andExpect(content().contentTypeCompatibleWith(MediaType.APPLICATION_PROBLEM_JSON))
                .andExpect(jsonPath("$.status").value(400))
                .andExpect(jsonPath("$.error").value("bad_request"))
                .andExpect(jsonPath("$.detail").value("limit 은 1~50 입니다."))
                .andExpect(jsonPath("$.instance").value("/api/v1/invalid"));
    }

    @Test
    @DisplayName("IllegalArgumentException 은 클라이언트 탓이 아니다 → 500, 예외 메시지 미노출")
    void 내부오류_500() throws Exception {
        mvc.perform(get("/api/v1/bug"))
                .andExpect(status().isInternalServerError())
                .andExpect(jsonPath("$.error").value("internal_server_error"))
                .andExpect(jsonPath("$.detail").value(ApiExceptionHandler.INTERNAL_DETAIL))
                .andExpect(content().string(not(containsString("secret-detail"))));
    }

    @Test
    @DisplayName("잘못된 JSON → Boot 기본 본문이 아니라 400 문제 상세")
    void 잘못된JSON_400() throws Exception {
        mvc.perform(post("/api/v1/body").contentType(MediaType.APPLICATION_JSON).content("{not json"))
                .andExpect(status().isBadRequest())
                .andExpect(content().contentTypeCompatibleWith(MediaType.APPLICATION_PROBLEM_JSON))
                .andExpect(jsonPath("$.error").value("bad_request"));
    }

    @Test
    @DisplayName("파라미터 형식 오류 → 400, 원문 값 없이 파라미터 이름만")
    void 파라미터형식_400() throws Exception {
        mvc.perform(get("/api/v1/typed").param("limit", "abc"))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.error").value("bad_request"))
                .andExpect(jsonPath("$.detail").value("limit 값이 올바르지 않습니다."));
    }

    @Test
    @DisplayName("지원하지 않는 메서드 → 405, 코드는 상태 이름 소문자")
    void 메서드_405() throws Exception {
        mvc.perform(delete("/api/v1/invalid"))
                .andExpect(status().isMethodNotAllowed())
                .andExpect(jsonPath("$.error").value("method_not_allowed"));
    }

    @Test
    @DisplayName("ResponseStatusException(401) → error 는 unauthenticated")
    void 상태예외_401() throws Exception {
        mvc.perform(get("/api/v1/no-session"))
                .andExpect(status().isUnauthorized())
                .andExpect(jsonPath("$.error").value("unauthenticated"))
                .andExpect(jsonPath("$.detail").value("세션에 계정이 없습니다."));
    }

    @Test
    @DisplayName("익명 상한 초과 → 429 anonymous_limit, 화면 문구는 detail")
    void 익명상한_429() throws Exception {
        mvc.perform(post("/api/v1/analyses"))
                .andExpect(status().isTooManyRequests())
                .andExpect(jsonPath("$.error").value("anonymous_limit"))
                .andExpect(jsonPath("$.detail").value("오늘은 마감"));
    }

    @Test
    @DisplayName("모델 API 한도(429) → 429 rate_limited")
    void 모델한도_429() throws Exception {
        mvc.perform(post("/api/v1/model-rate-limited"))
                .andExpect(status().isTooManyRequests())
                .andExpect(jsonPath("$.error").value("rate_limited"))
                .andExpect(jsonPath("$.detail").value("API 사용량 한도에 도달했습니다. 잠시 후 다시 시도해 주세요."));
    }

    @Test
    @DisplayName("모델 API 과부하(529) → 503 upstream_error")
    void 모델과부하_503() throws Exception {
        mvc.perform(post("/api/v1/model-overloaded"))
                .andExpect(status().isServiceUnavailable())
                .andExpect(jsonPath("$.error").value("upstream_error"))
                .andExpect(jsonPath("$.detail").value("현재 API를 사용할 수 없습니다. 잠시 후 다시 시도해 주세요."));
    }

    @Test
    @DisplayName("모델 API 응답 없음(연결·시간 초과) → 503 upstream_error, 예외 메시지 미노출")
    void 모델응답없음_503() throws Exception {
        mvc.perform(post("/api/v1/model-timeout"))
                .andExpect(status().isServiceUnavailable())
                .andExpect(jsonPath("$.error").value("upstream_error"))
                .andExpect(jsonPath("$.detail").value("현재 API를 사용할 수 없습니다. 잠시 후 다시 시도해 주세요."))
                .andExpect(content().string(not(containsString("secret-io-detail"))));
    }

    @Test
    @DisplayName("모델 API 가 우리 요청을 거절(401 등 4xx) → 500 internal_server_error")
    void 모델요청거절_500() throws Exception {
        mvc.perform(post("/api/v1/model-unauthorized"))
                .andExpect(status().isInternalServerError())
                .andExpect(jsonPath("$.error").value("internal_server_error"))
                .andExpect(jsonPath("$.detail").value(ApiExceptionHandler.INTERNAL_DETAIL));
    }
}
