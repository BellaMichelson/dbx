import { computed, onScopeDispose, ref } from "vue";
import * as api from "@/lib/backend/api";
import type {
  SchemaDiffDeployProgressEvent,
  SchemaSyncStatementState,
  SchemaSyncTransactionStatus,
} from "@/types/schemaDiff";

export interface SchemaSyncExecutionTarget {
  connectionId: string;
  database: string;
  schema?: string;
  destructiveConfirmed: boolean;
  /** Full SQL passed to the backend; the backend performs the dialect-aware split. */
  sql: string;
  /** Statements used for the preview list; must match backend split order. */
  statements: string[];
}

export interface SchemaSyncExecutionOptions {
  onDisconnected?: () => void;
}

const TERMINAL_PHASES = new Set(["committed", "rolled-back", "mixed"]);

function reconcileFromResult(
  statements: SchemaSyncStatementState[],
  result: any,
  fallbackTotal: number,
): { status: SchemaSyncTransactionStatus; executionId: string } {
  // Backend `TransactionStatus::as_str()` uses snake_case (`rolled_back`,
  // `rolling_back`) while progress events use kebab-case (`rolled-back`).
  // Normalize both so the final result always wins over optimistic events.
  const rawStatus = String(result?.status ?? "unknown");
  const statusText =
    rawStatus === "rolled_back" ? "rolled-back" : rawStatus === "rolling_back" ? "committing" : rawStatus;
  const status: SchemaSyncTransactionStatus = (
    ["committed", "rolled-back", "mixed", "pending", "committing"].includes(statusText)
      ? statusText
      : "unknown"
  ) as SchemaSyncTransactionStatus;
  const executionId = String(result?.transactionId ?? result?.transaction_id ?? "");
  const failures: Array<{ index: number; error: string }> = Array.isArray(result?.metadata?.failures)
    ? result.metadata.failures
    : [];
  const executedCount = Number(
    result?.executedCount ?? result?.executed_count ?? (fallbackTotal > 0 ? fallbackTotal : statements.length),
  );

  const failureByIndex = new Map<number, string>();
  for (const failure of failures) {
    failureByIndex.set(failure.index, failure.error);
  }

  statements.forEach((statement, index) => {
    const failure = failureByIndex.get(index);
    if (failure !== undefined) {
      statement.status = "failed";
      statement.error = failure;
      return;
    }
    if (statement.status === "failed") return;
    if (index < executedCount) {
      statement.status = "succeeded";
      statement.error = undefined;
    } else if (statement.status === "running" || statement.status === "pending") {
      statement.status = "skipped";
    }
  });

  return { status, executionId };
}

/**
 * Owns the state of one schema-diff deploy execution. Events are correlated by
 * execution ID, deduplicated by event index, and always reconciled against the
 * final backend result so the UI never trusts a "success" before commit.
 */
export function useSchemaSyncExecution(options: SchemaSyncExecutionOptions = {}) {
  const statements = ref<SchemaSyncStatementState[]>([]);
  const transactionStatus = ref<SchemaSyncTransactionStatus>("pending");
  const executionId = ref("");
  const running = ref(false);
  const overallError = ref("");
  const startedAt = ref(0);
  const finishedAt = ref(0);
  const lastEventIndex = ref(-1);
  const committed = ref(false);
  const disconnected = ref(false);

  let unsubscribe: (() => void) | null = null;
  let activeRunId = 0;

  const completedCount = computed(() => statements.value.filter((s) => s.status === "succeeded" || s.status === "failed").length);
  const failedCount = computed(() => statements.value.filter((s) => s.status === "failed").length);
  const skippedCount = computed(() => statements.value.filter((s) => s.status === "skipped").length);
  const totalCount = computed(() => statements.value.length);
  const progressPercent = computed(() => {
    if (totalCount.value === 0) return 0;
    return Math.round((completedCount.value / totalCount.value) * 100);
  });
  const isCommitting = computed(() => transactionStatus.value === "committing");
  const isTerminal = computed(() => TERMINAL_PHASES.has(transactionStatus.value));
  const allSucceeded = computed(() => transactionStatus.value === "committed" && failedCount.value === 0);

  function reset(target: SchemaSyncExecutionTarget, id: string) {
    statements.value = target.statements.map((sql, index) => ({ index, sql, status: "pending" }));
    transactionStatus.value = "pending";
    executionId.value = id;
    running.value = true;
    overallError.value = "";
    startedAt.value = Date.now();
    finishedAt.value = 0;
    lastEventIndex.value = -1;
    committed.value = false;
    disconnected.value = false;
  }

  function applyEvent(event: SchemaDiffDeployProgressEvent, runId: number) {
    if (runId !== activeRunId) return;
    if (event.executionId !== executionId.value) return;
    if (typeof event.eventIndex === "number" && event.eventIndex <= lastEventIndex.value) return;
    if (typeof event.eventIndex === "number") lastEventIndex.value = event.eventIndex;

    const total = event.total || statements.value.length;
    if (statements.value.length === 0 && total > 0) {
      statements.value = Array.from({ length: total }, (_, index) => ({
        index,
        sql: "",
        status: "pending" as const,
      }));
    }

    if (event.phase === "committing") {
      transactionStatus.value = "committing";
      return;
    }
    if (event.phase === "committed") {
      committed.value = true;
      transactionStatus.value = "committed";
      return;
    }
    if (event.phase === "rolled-back") {
      transactionStatus.value = "rolled-back";
      return;
    }
    if (event.phase === "mixed") {
      transactionStatus.value = "mixed";
      return;
    }

    const statement = statements.value[event.statementIndex];
    if (!statement) return;
    if (event.sql) statement.sql = event.sql;

    switch (event.phase) {
      case "statement-start":
        if (statement.status === "pending") statement.status = "running";
        break;
      case "statement-success":
        statement.status = "succeeded";
        statement.executionTimeMs = event.executionTimeMs;
        statement.error = undefined;
        break;
      case "statement-failure":
        statement.status = "failed";
        statement.executionTimeMs = event.executionTimeMs;
        statement.error = event.error ?? "Statement failed";
        break;
      default:
        break;
    }
  }

  async function execute(target: SchemaSyncExecutionTarget, id: string): Promise<{ result: any; executionId: string }> {
    const runId = ++activeRunId;
    reset(target, id);

    unsubscribe = await api.subscribeSchemaDiffDeployProgress(id, (event) => applyEvent(event, runId));
    if (runId !== activeRunId) {
      unsubscribe();
      unsubscribe = null;
      return { result: undefined, executionId: id };
    }

    try {
      const result = await api.executeScriptWith2pc(
        target.connectionId,
        target.database,
        [target.sql],
        target.schema,
        target.destructiveConfirmed,
        id,
      );

      const reconciled = reconcileFromResult(statements.value, result, target.statements.length);
      transactionStatus.value = reconciled.status;
      if (reconciled.executionId) executionId.value = reconciled.executionId;
      overallError.value = result?.error ?? "";
      return { result, executionId: executionId.value };
    } catch (error: any) {
      if (runId !== activeRunId) return { result: undefined, executionId: id };
      disconnected.value = true;
      overallError.value = error?.message ?? String(error);
      if (transactionStatus.value === "pending" || transactionStatus.value === "committing") {
        transactionStatus.value = "unknown";
      }
      options.onDisconnected?.();
      return { result: undefined, executionId: id };
    } finally {
      if (runId === activeRunId) {
        running.value = false;
        finishedAt.value = Date.now();
        if (unsubscribe) {
          unsubscribe();
          unsubscribe = null;
        }
      }
    }
  }

  function cancel() {
    activeRunId++;
    if (unsubscribe) {
      unsubscribe();
      unsubscribe = null;
    }
    running.value = false;
  }

  onScopeDispose(() => {
    activeRunId++;
    if (unsubscribe) unsubscribe();
  });

  return {
    statements,
    transactionStatus,
    executionId,
    running,
    overallError,
    startedAt,
    finishedAt,
    completedCount,
    failedCount,
    skippedCount,
    totalCount,
    progressPercent,
    isCommitting,
    isTerminal,
    allSucceeded,
    disconnected,
    execute,
    cancel,
  };
}
