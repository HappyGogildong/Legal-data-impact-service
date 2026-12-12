package com.lia.core.web;

import java.util.LinkedHashMap;
import java.util.Map;

import org.springframework.boot.autoconfigure.condition.ConditionalOnWebApplication;
import org.springframework.boot.web.error.ErrorAttributeOptions;
import org.springframework.boot.webmvc.error.DefaultErrorAttributes;
import org.springframework.http.HttpStatus;
import org.springframework.http.HttpStatusCode;
import org.springframework.stereotype.Component;
import org.springframework.web.context.request.WebRequest;

/**
 * 컨트롤러 밖에서 난 오류(필터 예외 등)가 Boot 오류 포워드(/error)로 갈 때도 문제 상세 모양으로(D92).
 * 키는 {@link ApiExceptionHandler} 와 같다.
 */
@Component
@ConditionalOnWebApplication(type = ConditionalOnWebApplication.Type.SERVLET)
class ProblemErrorAttributes extends DefaultErrorAttributes {

    @Override
    public Map<String, Object> getErrorAttributes(WebRequest request, ErrorAttributeOptions options) {
        Map<String, Object> boot = super.getErrorAttributes(request, ErrorAttributeOptions.defaults());
        int status = (Integer) boot.get("status");
        HttpStatus known = HttpStatus.resolve(status);
        String title = known == null ? "Error" : known.getReasonPhrase();

        Map<String, Object> problem = new LinkedHashMap<>();
        problem.put("type", "about:blank");
        problem.put("title", title);
        problem.put("status", status);
        problem.put("detail", status >= 500 ? ApiExceptionHandler.INTERNAL_DETAIL : title);
        problem.put("instance", boot.get("path"));
        problem.put(ApiExceptionHandler.CODE, ApiExceptionHandler.codeOf(HttpStatusCode.valueOf(status)));
        return problem;
    }
}
