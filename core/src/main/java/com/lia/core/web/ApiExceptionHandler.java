package com.lia.core.web;

import java.util.Locale;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.TypeMismatchException;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.HttpStatusCode;
import org.springframework.http.ProblemDetail;
import org.springframework.http.ResponseEntity;
import org.springframework.security.access.AccessDeniedException;
import org.springframework.security.core.AuthenticationException;
import org.springframework.security.web.csrf.CsrfException;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.RestControllerAdvice;
import org.springframework.web.context.request.WebRequest;
import org.springframework.web.servlet.mvc.method.annotation.ResponseEntityExceptionHandler;

import com.lia.core.auth.AccountNotFoundException;
import com.lia.core.domain.InvalidInputException;
import com.lia.core.feature.analysis.usage.AnonymousLimitException;
import com.lia.core.feature.bookmark.BookmarkLimitException;
import com.lia.core.feature.history.AnalysisExpiredException;
import com.lia.core.feature.history.HistoryLimitException;
import com.lia.core.feature.history.HistoryNotFoundException;
import com.lia.core.feature.law.LawNotFoundException;
import com.lia.core.feature.profile.ConsentRequiredException;
import com.lia.core.feature.subscription.SubscriptionLimitException;
import com.lia.core.lawdata.UnknownLawException;

/**
 * 모든 API 오류를 RFC 9457 문제 상세로([[service-api-spec]] §4.1, D92). 기계 분기 코드는 확장 필드 {@code error}.
 * Spring MVC 예외는 상위 클래스가 문제 상세로 만들고, 여기서는 {@code error} 코드만 덧붙인다.
 * 해소 실패·근거 부족은 예외가 아니라 200 본문(resolution/unmet)이다.
 */
@RestControllerAdvice
public class ApiExceptionHandler extends ResponseEntityExceptionHandler {

    static final String CODE = "error";
    static final String INTERNAL_DETAIL = "일시적인 오류가 발생했습니다. 잠시 뒤 다시 시도해 주세요.";

    private static final Logger log = LoggerFactory.getLogger(ApiExceptionHandler.class);

    @ExceptionHandler(InvalidInputException.class)
    ProblemDetail invalidInput(InvalidInputException e) {
        return problem(HttpStatus.BAD_REQUEST, "bad_request", e.getMessage());
    }

    /** /api/** 미인증(SecurityConfig 의 entry point 가 넘긴다). */
    @ExceptionHandler(AuthenticationException.class)
    ProblemDetail unauthenticated(AuthenticationException e) {
        return problem(HttpStatus.UNAUTHORIZED, "unauthenticated", "로그인이 필요합니다.");
    }

    /** 세션이 가리키는 계정이 이미 없음(다른 기기의 계정 삭제 등). */
    @ExceptionHandler(AccountNotFoundException.class)
    ProblemDetail accountNotFound(AccountNotFoundException e) {
        return problem(HttpStatus.UNAUTHORIZED, "unauthenticated", e.getMessage());
    }

    @ExceptionHandler(CsrfException.class)
    ProblemDetail csrf(CsrfException e) {
        return problem(HttpStatus.FORBIDDEN, "forbidden", "보안 토큰이 없거나 만료됐습니다. 새로고침한 뒤 다시 시도해 주세요.");
    }

    @ExceptionHandler(AccessDeniedException.class)
    ProblemDetail accessDenied(AccessDeniedException e) {
        return problem(HttpStatus.FORBIDDEN, "forbidden", "요청을 처리할 권한이 없습니다.");
    }

    /** 403 은 CSRF 실패와 구분되지 않아 409(D61). */
    @ExceptionHandler(ConsentRequiredException.class)
    ProblemDetail consentRequired(ConsentRequiredException e) {
        return problem(HttpStatus.CONFLICT, "consent_required", e.getMessage());
    }

    @ExceptionHandler({LawNotFoundException.class, UnknownLawException.class, HistoryNotFoundException.class})
    ProblemDetail notFound(RuntimeException e) {
        return problem(HttpStatus.NOT_FOUND, "not_found", e.getMessage());
    }

    @ExceptionHandler(BookmarkLimitException.class)
    ProblemDetail bookmarkLimit(BookmarkLimitException e) {
        return problem(HttpStatus.CONFLICT, "bookmark_limit", e.getMessage());
    }

    @ExceptionHandler(AnalysisExpiredException.class)
    ProblemDetail analysisExpired(AnalysisExpiredException e) {
        return problem(HttpStatus.CONFLICT, "analysis_expired", e.getMessage());
    }

    @ExceptionHandler(HistoryLimitException.class)
    ProblemDetail historyLimit(HistoryLimitException e) {
        return problem(HttpStatus.CONFLICT, "history_limit", e.getMessage());
    }

    @ExceptionHandler(SubscriptionLimitException.class)
    ProblemDetail subscriptionLimit(SubscriptionLimitException e) {
        return problem(HttpStatus.CONFLICT, "subscription_limit", e.getMessage());
    }

    @ExceptionHandler(AnonymousLimitException.class)
    ProblemDetail anonymousLimit(AnonymousLimitException e) {
        return problem(HttpStatus.TOO_MANY_REQUESTS, "anonymous_limit", e.getMessage());
    }

    /** 예외 메시지는 내부 정보라 응답에 싣지 않는다. */
    @ExceptionHandler(Exception.class)
    ProblemDetail unexpected(Exception e) {
        log.error("처리하지 못한 예외", e);
        return problem(HttpStatus.INTERNAL_SERVER_ERROR, codeOf(HttpStatus.INTERNAL_SERVER_ERROR), INTERNAL_DETAIL);
    }

    /** 쿼리·경로 파라미터 형식 오류(예: limit=abc) — 원문 값은 싣지 않고 파라미터 이름만 알린다. */
    @Override
    protected ResponseEntity<Object> handleTypeMismatch(
            TypeMismatchException ex, HttpHeaders headers, HttpStatusCode status, WebRequest request) {
        ProblemDetail body = problem(HttpStatus.BAD_REQUEST, "bad_request", ex.getPropertyName() + " 값이 올바르지 않습니다.");
        return handleExceptionInternal(ex, body, headers, status, request);
    }

    @Override
    protected ResponseEntity<Object> createResponseEntity(
            Object body, HttpHeaders headers, HttpStatusCode status, WebRequest request) {
        if (body instanceof ProblemDetail problem
                && (problem.getProperties() == null || !problem.getProperties().containsKey(CODE))) {
            problem.setProperty(CODE, codeOf(status));
        }
        return super.createResponseEntity(body, headers, status, request);
    }

    /** 표에 없는 상태의 코드 = HTTP 상태 이름 소문자. 401 만 "unauthenticated"(§4.1). */
    static String codeOf(HttpStatusCode status) {
        if (status.value() == HttpStatus.UNAUTHORIZED.value()) return "unauthenticated";
        HttpStatus known = HttpStatus.resolve(status.value());
        return known == null ? "http_" + status.value() : known.name().toLowerCase(Locale.ROOT);
    }

    private static ProblemDetail problem(HttpStatus status, String code, String detail) {
        ProblemDetail problem = ProblemDetail.forStatusAndDetail(status, detail);
        problem.setProperty(CODE, code);
        return problem;
    }
}
