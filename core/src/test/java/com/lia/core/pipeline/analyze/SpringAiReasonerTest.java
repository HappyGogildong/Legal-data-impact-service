package com.lia.core.pipeline.analyze;

import static org.junit.jupiter.api.Assertions.*;

import java.util.List;
import java.util.Map;

import org.junit.jupiter.api.Test;

import io.micrometer.observation.ObservationRegistry;
import org.springframework.ai.chat.messages.AssistantMessage;
import org.springframework.ai.chat.metadata.ChatGenerationMetadata;
import org.springframework.ai.chat.metadata.ChatResponseMetadata;
import org.springframework.ai.chat.metadata.DefaultUsage;
import org.springframework.ai.chat.model.ChatModel;
import org.springframework.ai.chat.model.ChatResponse;
import org.springframework.ai.chat.model.Generation;
import org.springframework.ai.chat.prompt.Prompt;

import com.lia.core.domain.analysis.ConfirmedFact;
import com.lia.core.domain.analysis.ImpactResult;
import com.lia.core.domain.user.HousingType;
import com.lia.core.domain.user.Sido;
import com.lia.core.domain.user.UserProfile;
import com.lia.core.observability.llm.LlmUsage;
import com.lia.core.observability.llm.UsageCapture;
import com.lia.core.pipeline.plan.QueryType;

/** SpringAiReasoner 단위 — meta 확정(모델명·버전·계층)과 응답에서 thinking 블록 거르기. 실 API 없음(고정 응답 ChatModel). */
class SpringAiReasonerTest {

    private static final String JSON = """
            {"lawRef":"LAW:A@2027-01-01","command":"SUMMARY","summary":"절차가 짧아져요",
             "claims":[{"statement":"통합심의","citations":["LAW:A@2027-01-01:art:18"],"confidence":0.9}],
             "impacts":[],"actions":[],"uncertainties":[],"disclaimer":"참고용"}
            """;

    /** 정해 둔 generation 목록을 그대로 돌려주는 ChatModel — Anthropic 응답의 블록 순서를 흉내 낸다. */
    private static ChatModel replying(Generation... generations) {
        return new ChatModel() {
            @Override
            public ChatResponse call(Prompt prompt) {
                return new ChatResponse(List.of(generations));
            }
        };
    }

    /** Spring AI 가 thinking 블록을 옮기는 모양 — 내용은 thinking 원문(Opus 5.5 기본은 빈 문자열), 메타데이터에 signature. */
    private static Generation thinking(String text) {
        return new Generation(AssistantMessage.builder().content(text).properties(Map.of("signature", "sig")).build());
    }

    private static Generation text(String text) {
        return new Generation(AssistantMessage.builder().content(text).build());
    }

    private static AnalysisContext context() {
        return new AnalysisContext(QueryType.SUMMARY, "LAW:A@2027-01-01", List.of());
    }

    @Test
    void thinking_블록이_앞에_와도_본문_JSON을_파싱한다() {
        // 실 Opus 5.5 응답: [thinking(빈 내용), text(JSON)] — 첫 generation 만 보면 "No content to map" 으로 실패했다
        ImpactResult out = new SpringAiReasoner(replying(thinking(""), text(JSON)), ObservationRegistry.NOOP).reason(context());

        assertEquals("절차가 짧아져요", out.summary());
        assertEquals(List.of("LAW:A@2027-01-01:art:18"), out.claims().get(0).citations());
    }

    /** 사용량 메타데이터가 붙은 실제 모양 — [thinking, 본문(종료 사유)] + 모델·토큰. */
    private static ChatModel replyingWithUsage(String json) {
        Generation body = new Generation(AssistantMessage.builder().content(json).build(),
                ChatGenerationMetadata.builder().finishReason("end_turn").build());
        ChatResponse response = new ChatResponse(List.of(thinking(""), body), ChatResponseMetadata.builder()
                .model("claude-opus-5-5-20261001").usage(new DefaultUsage(900, 120, 1020, null, 40L, 0L)).build());
        return new ChatModel() {
            @Override
            public ChatResponse call(Prompt prompt) {
                return response;
            }
        };
    }

    @Test
    void 사용량_기록판은_응답의_모델_토큰_종료_사유를_담는다() {
        UsageCapture capture = new UsageCapture();

        ImpactResult out = new SpringAiReasoner(replyingWithUsage(JSON), ObservationRegistry.NOOP).reason(context(), capture);

        assertEquals("절차가 짧아져요", out.summary());
        assertEquals(new LlmUsage("claude-opus-5-5-20261001", 900, 120, 40, 0, "end_turn"), capture.usage());
    }

    @Test
    void 요청_모델과_프롬프트_버전을_알린다() {
        SpringAiReasoner reasoner = new SpringAiReasoner(replying(text(JSON)), ObservationRegistry.NOOP);

        assertEquals(SpringAiReasoner.MODEL, reasoner.model());
        assertEquals(SpringAiReasoner.PROMPT_VERSION, reasoner.promptVersion());
    }

    @Test
    void 요약된_thinking_내용이_있어도_본문만_쓴다() {
        ImpactResult out = new SpringAiReasoner(replying(thinking("먼저 제18조를 본다…"), text(JSON)), ObservationRegistry.NOOP).reason(context());

        assertEquals("절차가 짧아져요", out.summary());
    }

    private static ImpactResult withMeta(String model) {
        return new ImpactResult("LAW:x@y", "DIFF", "요약",
                List.of(), List.of(), List.of(), null, List.of(), "면책",
                new ImpactResult.Meta(model, "?", "?"));
    }

    @Test
    void stampMeta는_실제_모델명과_버전으로_덮어쓴다() {
        ImpactResult out = SpringAiReasoner.stampMeta(withMeta("gpt"), QueryType.DIFF);
        assertEquals("claude-opus-5-5", out.meta().model(), "LLM의 잘못된 모델명 교정");
        assertEquals("0.3", out.meta().promptVersion());
    }

    @Test
    void 차원에서_계층을_도출한다() {
        assertEquals("A", SpringAiReasoner.stampMeta(withMeta("x"), QueryType.SUMMARY).meta().layer());
        assertEquals("A", SpringAiReasoner.stampMeta(withMeta("x"), QueryType.DIFF).meta().layer());
        assertEquals("B", SpringAiReasoner.stampMeta(withMeta("x"), QueryType.IMPACT).meta().layer());
        assertEquals("B", SpringAiReasoner.stampMeta(withMeta("x"), QueryType.ACTION).meta().layer());
    }

    @Test
    void 개인화_메시지에_프로필_라벨과_질문이_CONTEXT_뒤에_붙는다() {
        UserProfile profile = new UserProfile(null, 34, null, null, null, HousingType.전세, Sido.서울특별시);
        AnalysisContext ctx = new AnalysisContext(QueryType.IMPACT, "LAW:A@2027-01-01",
                List.of(new AnalysisContext.SourceBlock("LAW:A@2027-01-01:art:1", SourceType.ARTICLE, "제1조 본문")),
                profile, "주택법 내 영향과 대응 방안");

        String message = SpringAiReasoner.userMessage(ctx);

        assertTrue(message.indexOf("[PROFILE]") > message.indexOf("[CONTEXT]"), "PROFILE 은 CONTEXT 뒤");
        assertTrue(message.contains("나이: 34"));
        assertTrue(message.contains("주거: 전세"));
        assertTrue(message.contains("거주 시도: 서울특별시"));
        assertFalse(message.contains("직업:"), "없는 항목은 생략");
        assertTrue(message.contains("[QUESTION] 주택법 내 영향과 대응 방안"));
        assertTrue(message.contains("impacts") && message.contains("actions"), "Layer B TASK");
    }

    @Test
    void LayerA_메시지에는_프로필과_질문이_없다() {
        AnalysisContext ctx = new AnalysisContext(QueryType.SUMMARY, "LAW:A@2027-01-01",
                List.of(new AnalysisContext.SourceBlock("LAW:A@2027-01-01:art:1", SourceType.ARTICLE, "제1조 본문")));

        String message = SpringAiReasoner.userMessage(ctx);

        assertFalse(message.contains("[PROFILE]"));
        assertFalse(message.contains("[QUESTION]"));
    }

    @Test
    void content은_보존된다() {
        ImpactResult out = SpringAiReasoner.stampMeta(withMeta("gpt"), QueryType.SUMMARY);
        assertEquals("요약", out.summary());
        assertEquals("면책", out.disclaimer());
    }

    private static final List<AnalysisContext.SourceBlock> BLOCKS =
            List.of(new AnalysisContext.SourceBlock("LAW:A@2027-01-01:art:1", SourceType.ARTICLE, "제1조 본문"));
    private static final UserProfile ADULT = new UserProfile(null, 34, null, null, null, HousingType.전세, null);

    @Test
    void 첫_개인화_메시지는_상황_질문을_요청한다_기존_지시는_그대로() {
        String message = SpringAiReasoner.userMessage(
                new AnalysisContext(QueryType.IMPACT, "LAW:A@2027-01-01", BLOCKS, ADULT, "내 영향"));
        assertTrue(message.contains("situationQuestions"));
        assertTrue(message.contains("최대 3개"));
        assertTrue(message.contains("impacts·actions 를 모두 채운다"), "기존 TASK 문장 유지");
    }

    @Test
    void 재생성_메시지는_SITUATION_과_대응_방안만_지시하고_질문원문_userId_없음() {
        AnalysisContext ctx = new AnalysisContext(QueryType.ACTION, "LAW:A@2027-01-01", BLOCKS, ADULT, null,
                List.of(new ConfirmedFact("계약을 2026-11-01 이전에 맺었나요?", "예")));

        String message = SpringAiReasoner.userMessage(ctx);

        assertTrue(message.contains("[SITUATION]"));
        assertTrue(message.contains("- 계약을 2026-11-01 이전에 맺었나요?: 예"));
        assertTrue(message.contains("situationNote"));
        assertFalse(message.contains("[QUESTION]"));
        assertFalse(message.contains("userId"));
    }

    @Test
    void LayerA_메시지에는_SITUATION_이_없다() {
        assertFalse(SpringAiReasoner.userMessage(context()).contains("[SITUATION]"));
    }

    @Test
    void 개인화_추론은_상황_질문과_단계_설명을_받고_meta_를_찍는다() {
        String json = """
                {"lawRef":"LAW:A@2027-01-01","command":"IMPACT","summary":"요약","claims":[],"impacts":[],
                 "actions":[{"what":"확인","deadline":null,"basis":["LAW:A@2027-01-01:art:1"],"situationNote":"이유"}],
                 "uncertainties":[],"disclaimer":"참고용",
                 "situationQuestions":[{"text":"계약했나요?","basis":"LAW:A@2027-01-01:art:1","answerType":"YES_NO","options":null}]}
                """;
        AnalysisContext ctx = new AnalysisContext(QueryType.IMPACT, "LAW:A@2027-01-01", BLOCKS, ADULT, "내 영향");

        PersonalizedOutput out = new SpringAiReasoner(replying(thinking(""), text(json)), ObservationRegistry.NOOP).reasonPersonalized(ctx);

        assertEquals("B", out.result().meta().layer());
        assertEquals("q1", out.questions().get(0).id());
        assertEquals(1, out.stepNotes().size());
        assertEquals("이유", out.stepNotes().get(0).note());
    }
}
