<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import { Check, X, Loader2, Clock, ChevronDown, ChevronRight, AlertTriangle, Database } from "@lucide/vue";
import type {
  SchemaSyncStatementState,
  SchemaSyncStatementStatus,
  SchemaSyncTransactionStatus,
} from "@/types/schemaDiff";

const { t } = useI18n();

const props = defineProps<{
  statements: SchemaSyncStatementState[];
  transactionStatus: SchemaSyncTransactionStatus;
  executionId: string;
  running: boolean;
  overallError: string;
  progressPercent: number;
  completedCount: number;
  failedCount: number;
  skippedCount: number;
  totalCount: number;
  isCommitting: boolean;
  disconnected: boolean;
}>();

const expandedIndex = ref<number | null>(null);

const statusLabel = computed(() => {
  const map: Record<SchemaSyncTransactionStatus, string> = {
    pending: t("schemaSync.statusPending"),
    committing: t("schemaSync.statusCommitting"),
    committed: t("schemaSync.statusCommitted"),
    "rolled-back": t("schemaSync.statusRolledBack"),
    mixed: t("schemaSync.statusMixed"),
    unknown: t("schemaSync.statusUnknown"),
  };
  return map[props.transactionStatus] ?? props.transactionStatus;
});

function statementStatusLabel(status: SchemaSyncStatementStatus): string {
  const map: Record<SchemaSyncStatementStatus, string> = {
    pending: t("schemaSync.stmtPending"),
    running: t("schemaSync.stmtRunning"),
    succeeded: t("schemaSync.stmtSucceeded"),
    failed: t("schemaSync.stmtFailed"),
    skipped: t("schemaSync.stmtSkipped"),
  };
  return map[status] ?? status;
}

function toggle(index: number) {
  expandedIndex.value = expandedIndex.value === index ? null : index;
}

function sqlSummary(sql: string): string {
  const single = sql.replace(/\s+/g, " ").trim();
  return single.length > 90 ? `${single.slice(0, 90)}…` : single;
}
</script>

<template>
  <div class="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden">
    <div class="rounded-lg border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-700 dark:bg-slate-900">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex items-center gap-2 text-sm font-medium text-slate-700 dark:text-slate-200">
          <Database :size="16" />
          <span>{{ statusLabel }}</span>
          <Loader2 v-if="running || isCommitting" :size="14" class="animate-spin text-blue-600" />
        </div>
        <span class="font-mono text-xs text-slate-400">{{ executionId }}</span>
      </div>

      <div class="mt-3 h-2 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
        <div
          class="h-full rounded-full bg-blue-600 transition-all duration-300"
          :style="{ width: `${progressPercent}%` }"
        />
      </div>

      <div class="mt-3 flex flex-wrap gap-4 text-xs text-slate-500 dark:text-slate-400">
        <span>{{ t("schemaSync.progress", { completed: completedCount, total: totalCount }) }}</span>
        <span class="text-green-700 dark:text-green-400">{{ t("schemaSync.successCount", { count: completedCount - failedCount }) }}</span>
        <span class="text-red-600 dark:text-red-400">{{ t("schemaSync.failureCount", { count: failedCount }) }}</span>
        <span v-if="skippedCount > 0" class="text-slate-500">{{ t("schemaSync.skippedCount", { count: skippedCount }) }}</span>
      </div>

      <div v-if="disconnected" class="mt-3 flex items-center gap-2 rounded border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-300">
        <AlertTriangle :size="14" />
        {{ t("schemaSync.disconnected") }}
      </div>
      <div v-else-if="overallError" class="mt-3 rounded border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-800 dark:bg-red-950/40 dark:text-red-300">
        {{ overallError }}
      </div>
    </div>

    <div class="min-h-0 flex-1 overflow-y-auto rounded-lg border border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-900">
      <button
        v-for="statement in statements"
        :key="statement.index"
        type="button"
        class="flex w-full items-start gap-3 border-b border-slate-100 px-3 py-2 text-left transition-colors hover:bg-slate-50 dark:border-slate-800 dark:hover:bg-slate-800/60"
        @click="toggle(statement.index)"
      >
        <component
          :is="statement.status === 'running' ? Loader2 : statement.status === 'succeeded' ? Check : statement.status === 'failed' ? X : Clock"
          :size="15"
          class="mt-0.5 shrink-0"
          :class="{
            'animate-spin text-blue-600': statement.status === 'running',
            'text-green-600 dark:text-green-400': statement.status === 'succeeded',
            'text-red-600 dark:text-red-400': statement.status === 'failed',
            'text-slate-400': statement.status === 'pending' || statement.status === 'skipped',
          }"
        />
        <span class="w-6 shrink-0 font-mono text-xs text-slate-400">{{ statement.index + 1 }}</span>
        <span class="min-w-0 flex-1">
          <span class="block truncate font-mono text-xs text-slate-700 dark:text-slate-200">{{ sqlSummary(statement.sql) }}</span>
          <span v-if="expandedIndex === statement.index" class="mt-2 block whitespace-pre-wrap break-all rounded bg-slate-50 p-2 font-mono text-[11px] text-slate-600 dark:bg-slate-800 dark:text-slate-300">{{ statement.sql }}</span>
          <span v-if="statement.error" class="mt-1 block text-xs text-red-600 dark:text-red-400">{{ statement.error }}</span>
        </span>
        <span class="shrink-0 text-xs text-slate-400">{{ statementStatusLabel(statement.status) }}</span>
        <span v-if="statement.executionTimeMs !== undefined" class="shrink-0 font-mono text-xs text-slate-400">{{ statement.executionTimeMs }}ms</span>
        <component :is="expandedIndex === statement.index ? ChevronDown : ChevronRight" :size="14" class="mt-0.5 shrink-0 text-slate-400" />
      </button>

      <div v-if="statements.length === 0" class="px-3 py-6 text-center text-xs text-slate-400">
        {{ t("schemaSync.noStatements") }}
      </div>
    </div>
  </div>
</template>
