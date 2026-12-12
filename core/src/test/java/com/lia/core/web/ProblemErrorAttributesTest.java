package com.lia.core.web;

import static org.junit.jupiter.api.Assertions.assertEquals;

import java.util.Map;

import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.springframework.boot.web.error.ErrorAttributeOptions;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.web.context.request.ServletWebRequest;

import jakarta.servlet.RequestDispatcher;

/** 컨트롤러 밖 오류가 Boot 오류 포워드로 가도 문제 상세 모양(D92). */
class ProblemErrorAttributesTest {

    private static Map<String, Object> forward(int status, String path) {
        var request = new MockHttpServletRequest();
        request.setAttribute(RequestDispatcher.ERROR_STATUS_CODE, status);
        request.setAttribute(RequestDispatcher.ERROR_REQUEST_URI, path);
        request.setAttribute(RequestDispatcher.ERROR_EXCEPTION, new IllegalStateException("secret-detail"));
        return new ProblemErrorAttributes().getErrorAttributes(
                new ServletWebRequest(request), ErrorAttributeOptions.defaults());
    }

    @Test
    @DisplayName("필터에서 난 500 → 문제 상세, 고정 문구, 예외 메시지 미노출")
    void 서버오류() {
        assertEquals(Map.of(
                "type", "about:blank",
                "title", "Internal Server Error",
                "status", 500,
                "detail", ApiExceptionHandler.INTERNAL_DETAIL,
                "instance", "/api/v1/profile",
                "error", "internal_server_error"), forward(500, "/api/v1/profile"));
    }

    @Test
    @DisplayName("4xx 는 상태 이름이 코드")
    void 클라이언트오류() {
        Map<String, Object> body = forward(404, "/nope");
        assertEquals("not_found", body.get("error"));
        assertEquals(404, body.get("status"));
    }
}
