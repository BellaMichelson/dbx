import assert from "node:assert/strict";
import { effectScope } from "vue";
import { test, vi } from "vitest";

const { progressHandlers, executeScriptWith2pc, subscribeSchemaDiffDeployProgress } = vi.hoisted(() => {
  const handlers: Array<(event: any) => void> = [];
  return {
    progressHandlers: handlers,
    executeScriptWith2pc: vi.fn(),
    subscribeSchemaDiffDeployProgress: vi.fn(async (_id: string, handler: (event: any) => void) => {
      handlers.push(handler);
      return () => {
        const index = handlers.indexOf(handler);
        if (index >= 0) handlers.splice(index, 1);
      };
    }),
  };
});

vi.mock("../../apps/desktop/src/lib/backend/api.ts", () => ({
  executeScriptWith2pc,
  subscribeSchemaDiffDeployProgress,
}));

import { useSchemaSyncExecution } from "../../apps/desktop/src/composables/useSchemaSyncExecution.ts";

function emit(event: Record<string, unknown>) {
  for (const handler of [...progressHandlers]) handler(event);
}

function target(statementCount = 3) {
  return {
    connectionId: "conn",
    database: "db",
    schema: "public",
    destructiveConfirmed: false,
    sql: "SELECT 1; SELECT 2; SELECT 3;",
    statements: Array.from({ length: statementCount }, (_, index) => `SELECT ${index + 1}`),
  };
}

test("tracks real statement events and commit phase with dedup and isolation", async () => {
  const scope = effectScope();
  const execution = scope.run(() => useSchemaSyncExecution())!;
  executeScriptWith2pc.mockResolvedValue({ status: "committed", executed_count: 3 });

  const pending = execution.execute(target(), "exec-1");
  await vi.waitFor(() => assert.equal(progressHandlers.length, 1));

  emit({ executionId: "other-exec", eventIndex: 0, statementIndex: 0, total: 3, phase: "statement-success", sql: "SELECT 1", executionTimeMs: 1 });
  assert.equal(execution.statements.value[0].status, "pending");

  emit({ executionId: "exec-1", eventIndex: 0, statementIndex: 0, total: 3, phase: "statement-start", sql: "SELECT 1", executionTimeMs: 0 });
  assert.equal(execution.statements.value[0].status, "running");

  emit({ executionId: "exec-1", eventIndex: 1, statementIndex: 0, total: 3, phase: "statement-success", sql: "SELECT 1", executionTimeMs: 5 });
  assert.equal(execution.statements.value[0].status, "succeeded");
  assert.equal(execution.completedCount.value, 1);

  // Duplicate/out-of-order event must be ignored.
  emit({ executionId: "exec-1", eventIndex: 1, statementIndex: 1, total: 3, phase: "statement-success", sql: "SELECT 9", executionTimeMs: 5 });
  assert.equal(execution.statements.value[1].status, "pending");

  emit({ executionId: "exec-1", eventIndex: 2, statementIndex: 1, total: 3, phase: "statement-failure", sql: "SELECT 2", executionTimeMs: 7, error: "boom" });
  assert.equal(execution.statements.value[1].status, "failed");
  assert.equal(execution.failedCount.value, 1);

  emit({ executionId: "exec-1", eventIndex: 3, statementIndex: 2147483647, total: 3, phase: "committing", sql: "", executionTimeMs: 0 });
  assert.equal(execution.isCommitting.value, true);

  await pending;
  scope.stop();
});

test("reconciles final result over missing events and marks unexecuted statements skipped", async () => {
  const scope = effectScope();
  const execution = scope.run(() => useSchemaSyncExecution())!;
  executeScriptWith2pc.mockResolvedValue({
    status: "rolled_back",
    executed_count: 1,
    metadata: { failures: [{ index: 1, error: "syntax error" }] },
  });

  const pending = execution.execute(target(), "exec-2");
  await vi.waitFor(() => assert.equal(progressHandlers.length, 1));
  emit({ executionId: "exec-2", eventIndex: 0, statementIndex: 0, total: 3, phase: "statement-start", sql: "SELECT 1", executionTimeMs: 0 });

  await pending;
  assert.equal(execution.transactionStatus.value, "rolled-back");
  assert.equal(execution.statements.value[0].status, "succeeded");
  assert.equal(execution.statements.value[1].status, "failed");
  assert.equal(execution.statements.value[2].status, "skipped");
  scope.stop();
});

test("surfaces disconnection without re-running and keeps result unconfirmed", async () => {
  const scope = effectScope();
  let disconnectedNotified = false;
  const execution = scope.run(() => useSchemaSyncExecution({ onDisconnected: () => { disconnectedNotified = true; } }))!;
  executeScriptWith2pc.mockRejectedValue(new Error("network lost"));

  await execution.execute(target(), "exec-3");
  assert.equal(disconnectedNotified, true);
  assert.equal(execution.disconnected.value, true);
  assert.equal(execution.transactionStatus.value, "unknown");
  assert.equal(executeScriptWith2pc.mock.calls.filter((call) => call[5] === "exec-3").length, 1);
  scope.stop();
});
