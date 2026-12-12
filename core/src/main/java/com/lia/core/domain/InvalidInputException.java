package com.lia.core.domain;

/** 클라이언트 입력이 규칙을 어김 — API 는 400(D92). 메시지는 화면에 그대로 나가므로 사용자에게 보일 문장만 담는다. */
public class InvalidInputException extends RuntimeException {

    public InvalidInputException(String message) {
        super(message);
    }

    public InvalidInputException(String message, Throwable cause) {
        super(message, cause);
    }
}
