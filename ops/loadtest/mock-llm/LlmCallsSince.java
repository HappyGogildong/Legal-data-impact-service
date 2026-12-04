import java.sql.DriverManager;
import java.sql.Timestamp;
import java.time.Instant;

public class LlmCallsSince {
    public static void main(String[] args) throws Exception {
        String sql = "select purpose, count(*) rows_, count(*) filter (where succeeded) ok, sum(input_tokens) input, sum(output_tokens) output"
                + " from llm_calls where called_at >= ? group by 1 order by 1";
        try (var connection = DriverManager.getConnection("jdbc:postgresql://localhost:5432/lia", "lia", "lia");
             var statement = connection.prepareStatement(sql)) {
            statement.setTimestamp(1, Timestamp.from(Instant.parse(args[0])));
            var result = statement.executeQuery();
            System.out.printf("%-16s %5s %4s %7s %7s%n", "purpose", "rows", "ok", "input", "output");
            System.out.println("-".repeat(44));
            while (result.next()) {
                System.out.printf("%-16s %5d %4d %7d %7s%n", result.getString(1), result.getLong(2), result.getLong(3),
                        result.getLong(4), result.getObject(5) == null ? "" : result.getObject(5));
            }
        }
    }
}
