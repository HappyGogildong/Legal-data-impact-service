package com.lia.core.pipeline.plan;

import java.time.Instant;

import org.springframework.ai.anthropic.AnthropicChatOptions;
import org.springframework.ai.chat.client.ChatClient;
import org.springframework.ai.chat.model.ChatModel;

import io.micrometer.observation.ObservationRegistry;

import com.lia.core.observability.llm.LlmCall;
import com.lia.core.observability.llm.LlmCallRecorder;
import com.lia.core.observability.llm.LlmPurpose;
import com.lia.core.observability.llm.UsageCapture;
import com.lia.core.observability.llm.UsageCaptureAdvisor;

/**
 * {@link QueryTranslator}의 Spring AI 구현 — 자연어를 {@link AnalysisQueryDraft}로 번역(D46).
 *
 * <p>모델 <b>Haiku 4.5</b>(추출·분류는 저비용 티어링; 실제 분석 생성은 Opus, component-specs §3.3).
 * 구조화 출력은 `.entity(AnalysisQueryDraft.class)` — BeanOutputConverter가 스키마를 생성해 강제한다.
 * 이 클래스가 파이프라인의 <b>유일한 LLM 자유도</b>이며, 이후 경로는 결정론이다.
 */
public class SpringAiQueryTranslator implements QueryTranslator {

    /** component-specs §3.3 — 분류·추출 저비용 모델. */
    static final String MODEL = "claude-haiku-4-5-20251001";

    private static final String SYSTEM = """
            너는 한국 법령 서비스의 질의 분석기다. 사용자의 자연어 질의를 구조화된 초안으로 번역한다.
            판단만 하고 답을 지어내지 않는다.

            - isLawQuery: 법령/제도/규제에 관한 질의면 true, 아니면(잡담·오프토픽) false.
            - targetKind: 특정 법령을 지목하면 REFERENCE, "나에게 영향 있을 법 찾아줘"처럼 탐색이면 DISCOVERY.
            - primaryType 과 types(집합): LOOKUP(발견)·SUMMARY(요약)·DIFF(변경점)·IMPACT(내 영향)·ACTION(대응).
              포괄 질의는 여러 개. 애매하면 REFERENCE는 SUMMARY, DISCOVERY는 LOOKUP을 기본으로.
            - REFERENCE면 lawName(과 있으면 articleNo)을 뽑는다. DISCOVERY면 keywords·conditions·domains를 뽑는다.
            - lawName 은 정식 법령명으로 쓴다. 약칭·줄임말은 정식 명칭으로 푼다
              (예: 공정거래법 → 독점규제 및 공정거래에 관한 법률). 정식 명칭을 확실히 모르면 사용자가 쓴 그대로 둔다.
              시행령·시행규칙은 사용자가 말했을 때만 붙인다.
            - intentSummary: 사용자가 알고 싶은 것 한 줄.
            해소·검색은 하지 않는다 — 오직 질의를 분류·추출한다.
            """;

    private final ChatClient chat;
    private final LlmCallRecorder recorder;

    /**
     * {@code ChatModel}을 명시 주입한다 — openai(임베딩)·anthropic 두 채팅 모델이 공존해
     * 자동설정 {@code ChatClient.Builder}가 모호하므로, 호출부가 Anthropic 모델을 골라 넘긴다.
     *
     * @param recorder 분류 호출마다 CLASSIFY 한 행(D83) — 본 처리를 막지 않는 구현을 넘긴다
     */
    public SpringAiQueryTranslator(ChatModel chatModel, LlmCallRecorder recorder, ObservationRegistry observations) {
        this.chat = ChatClient.builder(chatModel, observations, null, null)
                .defaultOptions(AnthropicChatOptions.builder().model(MODEL))
                .defaultAdvisors(new UsageCaptureAdvisor())
                .defaultSystem(SYSTEM)
                .build();
        this.recorder = recorder;
    }

    @Override
    public AnalysisQueryDraft translate(String query) {
        UsageCapture usage = new UsageCapture();
        Instant calledAt = Instant.now();
        AnalysisQueryDraft draft;
        try {
            draft = chat.prompt().user(query).advisors(a -> a.param(UsageCapture.KEY, usage))
                    .call().entity(AnalysisQueryDraft.class);
        } catch (RuntimeException e) {
            recorder.record(LlmCall.single(calledAt, LlmPurpose.CLASSIFY, MODEL, false, usage.usage()));
            throw e;
        }
        recorder.record(LlmCall.single(calledAt, LlmPurpose.CLASSIFY, MODEL, true, usage.usage()));
        return draft;
    }
}
