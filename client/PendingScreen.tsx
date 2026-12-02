import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import type { Bot } from "../shared/bot";
import { PENDING_KINDS, type PendingItem, type PendingKind } from "../shared/pending";
import { pendingListRpc, tasksListRpc } from "../shared/rpc";
import type { Task } from "../shared/tasks";
import { relativeTime } from "../shared/time";
import { CONTENT_MAX_WIDTH, errorText, nativeTokens, useHover } from "./native";
import { attentionTasks, pendingGates } from "./tasks-pending";
import { ui } from "./typography";
import { tooltip } from "./ui/Tooltip";

type Colors = PluginTheme["colors"];

const KIND_LABELS: Record<PendingKind, string> = {
  permission: "Permission",
  proposal: "Proposal",
  interaction: "Question",
};

/** 任务状态文案；未知状态直接显示原值，避免静默吞掉新状态。 */
const TASK_STATUS_LABELS: Record<string, string> = {
  failed: "Failed",
  blocked: "Blocked",
  "waiting-gate": "Waiting for decision",
};

/**
 * 任务要回到的聊天：优先发起该任务的 Bot 聊天（requester.kind === "bot"），
 * 否则找正在执行的派发；派发已结束（failed/blocked）时回退到最近一次尝试的 worker chat。
 * 一次尝试都没有才不显示这一行。
 */
function taskChat(task: Task): { botId: string; chatId: string } | null {
  if (task.requester.kind === "bot") {
    return { botId: task.requester.botId, chatId: task.requester.agentId };
  }
  const dispatch = task.activeDispatchId;
  const attempt = (dispatch ? task.attempts.find((item) => item.dispatchId === dispatch) : undefined) ?? task.attempts.at(-1);
  return attempt ? { botId: task.targetBotId, chatId: attempt.agentId } : null;
}

/** 复用既有 onOpen 的 `botId + agentId` 契约；kind/requestId 只是占位。 */
function chatItem(botId: string, chatId: string, title: string, createdAt: string | null): PendingItem {
  return { botId, agentId: chatId, kind: "interaction", requestId: chatId, title, createdAt };
}

// 只读列表：点击一行回到原聊天，由原卡片完成决定；这里不提供任何决策按钮。
export function PendingScreen({
  colors,
  bots,
  compact,
  hostHeader = false,
  bottomInset,
  onBack,
  onOpen,
}: {
  colors: Colors;
  bots: readonly Bot[];
  compact: boolean;
  hostHeader?: boolean;
  /** The home indicator on phones. */
  bottomInset: number;
  onBack?: () => void;
  onOpen(item: PendingItem): void;
}) {
  const tokens = nativeTokens(colors);
  const load = useRpc(pendingListRpc);
  const loadTasks = useRpc(tasksListRpc);
  const query = useQuery({
    queryKey: ["paseo-bots", "pending"],
    queryFn: () => load({}),
    refetchInterval: 15_000,
  });
  // 任务与 Gate 单独查询：它失败时只加一条警告，绝不拖垮原有的待处理列表。
  const tasksQuery = useQuery({
    queryKey: ["paseo-bots", "pending-tasks"],
    queryFn: () => loadTasks({}),
    refetchInterval: 15_000,
  });
  const data = query.data;
  const tasks = tasksQuery.data?.tasks ?? [];
  const gates = tasksQuery.data?.gates ?? [];
  const taskById = new Map(tasks.map((task) => [task.taskId, task]));
  const botName = (botId: string) => bots.find((bot) => bot.id === botId)?.name ?? botId;
  const lastUpdated = query.dataUpdatedAt ? new Date(query.dataUpdatedAt).toLocaleTimeString() : null;
  const missing = data
    ? PENDING_KINDS.filter((kind) => !data.coverage[kind === "interaction" ? "interactions" : kind === "proposal" ? "proposals" : "permissions"])
    : [];
  // 只保留能回到原聊天、且确实需要用户关注的行。
  const taskRows = attentionTasks(tasks).flatMap((task) => {
    const chat = taskChat(task);
    return chat ? [{ task, ...chat }] : [];
  });
  const gateRows = pendingGates(gates).flatMap((gate) => {
    const chatId = gate.chatId?.trim();
    const task = taskById.get(gate.taskId);
    const botId = task?.targetBotId?.trim();
    return chatId && botId ? [{ gate, chatId, botId, objective: task?.objective }] : [];
  });
  const nothingPending = data && data.items.length === 0 && tasksQuery.isSuccess && taskRows.length === 0 && gateRows.length === 0;

  return (
    <View style={{ flex: 1, backgroundColor: colors.surface0 }}>
      <View style={{ height: compact ? 56 : 48, flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: compact ? 4 : 12, borderBottomWidth: 1, borderBottomColor: colors.border }}>
        {onBack && !hostHeader ? (
          <Pressable accessibilityRole="button" accessibilityLabel="Back" {...tooltip("Back", "bottom")} onPress={onBack} style={({ pressed }) => ({ padding: 12, borderRadius: 8, backgroundColor: pressed ? tokens.interactionHighlight : "transparent" })}>
            <Icon name="ArrowLeft" size={20} color={colors.foregroundMuted} />
          </Pressable>
        ) : null}
        {hostHeader ? null : <Text style={{ fontSize: ui(14), fontWeight: "300", color: colors.foreground }}>Inbox</Text>}
        {compact ? null : <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, fontSize: ui(14), color: colors.foregroundMuted }}>Everything waiting on your answer, across bots</Text>}
        <View style={{ flex: 1 }} />
        {data ? (
          <Text numberOfLines={1} style={{ fontSize: ui(12), color: colors.foregroundMuted }}>
            {data.items.length} {data.items.length === 1 ? "item" : "items"} · updated {relativeTime(data.generatedAt)}
          </Text>
        ) : null}
      </View>

      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: compact ? 16 : 24, paddingBottom: (compact ? 16 : 24) + bottomInset, alignItems: "center" }}>
        <View style={{ width: "100%", maxWidth: CONTENT_MAX_WIDTH, gap: 16 }}>
          {query.isError || tasksQuery.isError || missing.length > 0 || (data?.remoteSkipped ?? 0) > 0 ? (
            <View style={{ padding: 12, borderRadius: 10, backgroundColor: colors.surface1, gap: 4 }}>
              {query.isError ? (
                <Text style={{ fontSize: ui(12), color: colors.statusDanger }}>
                  Couldn't refresh: {errorText(query.error)}{lastUpdated ? ` Showing the last data from ${lastUpdated}.` : ""}
                </Text>
              ) : null}
              {tasksQuery.isError ? (
                <Text style={{ fontSize: ui(12), color: colors.statusWarning }}>
                  Couldn't load tasks and decision gates: {errorText(tasksQuery.error)}. The rest of the inbox is still shown.
                </Text>
              ) : null}
              {missing.length > 0 ? (
                <Text style={{ fontSize: ui(12), color: colors.statusWarning }}>
                  These sources couldn't be read: {missing.map((kind) => KIND_LABELS[kind]).join(", ")}. The list is incomplete.
                </Text>
              ) : null}
              {(data?.remoteSkipped ?? 0) > 0 ? (
                <Text style={{ fontSize: ui(12), color: colors.foregroundMuted }}>
                  {data!.remoteSkipped} {data!.remoteSkipped === 1 ? "bot runs" : "bots run"} on another host, so its permissions aren't included here.
                </Text>
              ) : null}
            </View>
          ) : null}

          {!data && query.isLoading ? (
            <View style={{ padding: 24, alignItems: "center" }}><ActivityIndicator color={colors.foregroundMuted} accessibilityLabel="Loading pending work" /></View>
          ) : nothingPending ? (
            <View style={{ padding: 24, borderRadius: 12, backgroundColor: colors.surface1, alignItems: "center", gap: 8 }}>
              <Text style={{ fontSize: ui(14), color: colors.foreground }}>Nothing needs you right now</Text>
              <Text style={{ fontSize: ui(14), color: colors.foregroundMuted, textAlign: "center", maxWidth: 420 }}>
                Permissions, proposals, questions, tasks and decision gates from your bots will appear here while they wait.
              </Text>
            </View>
          ) : null}

          {PENDING_KINDS.map((kind) => {
            const items = (data?.items ?? []).filter((item) => item.kind === kind);
            if (items.length === 0) return null;
            return (
              <View key={kind} style={{ gap: 8 }}>
                <Text style={{ fontSize: ui(12), fontWeight: "500", color: colors.foregroundMuted }}>{KIND_LABELS[kind]}</Text>
                <View style={{ borderRadius: 12, overflow: "hidden", borderWidth: 1, borderColor: colors.border }}>
                  {items.map((item, index) => (
                    <PendingRow
                      key={`${item.kind}:${item.requestId}`}
                      colors={colors}
                      item={item}
                      botName={botName(item.botId)}
                      divider={index > 0}
                      onPress={() => onOpen(item)}
                    />
                  ))}
                </View>
              </View>
            );
          })}

          {taskRows.length > 0 ? (
            <View style={{ gap: 8 }}>
              <Text style={{ fontSize: ui(12), fontWeight: "500", color: colors.foregroundMuted }}>Tasks needing attention</Text>
              <View style={{ borderRadius: 12, overflow: "hidden", borderWidth: 1, borderColor: colors.border }}>
                {taskRows.map((row, index) => (
                  <ReadOnlyRow
                    key={row.task.taskId}
                    colors={colors}
                    icon="ListChecks"
                    title={row.task.objective}
                    meta={[botName(row.botId), TASK_STATUS_LABELS[row.task.status] ?? row.task.status, relativeTime(row.task.updatedAt)].filter(Boolean).join(" · ")}
                    metaColor={row.task.status === "failed" ? colors.statusDanger : row.task.status === "blocked" ? colors.statusWarning : colors.foregroundMuted}
                    divider={index > 0}
                    onPress={() => onOpen(chatItem(row.botId, row.chatId, row.task.objective, row.task.updatedAt))}
                  />
                ))}
              </View>
            </View>
          ) : null}

          {gateRows.length > 0 ? (
            <View style={{ gap: 8 }}>
              <Text style={{ fontSize: ui(12), fontWeight: "500", color: colors.foregroundMuted }}>Decision gates</Text>
              <View style={{ borderRadius: 12, overflow: "hidden", borderWidth: 1, borderColor: colors.border }}>
                {gateRows.map((row, index) => (
                  <ReadOnlyRow
                    key={row.gate.gateId}
                    colors={colors}
                    icon="MessageSquare"
                    title={row.gate.question}
                    meta={[row.objective, relativeTime(row.gate.createdAt)].filter(Boolean).join(" · ")}
                    metaColor={colors.foregroundMuted}
                    divider={index > 0}
                    onPress={() => onOpen(chatItem(row.botId, row.chatId, row.gate.question, row.gate.createdAt))}
                  />
                ))}
              </View>
            </View>
          ) : null}
        </View>
      </ScrollView>
    </View>
  );
}

function PendingRow({ colors, item, botName, divider, onPress }: { colors: Colors; item: PendingItem; botName: string; divider: boolean; onPress(): void }) {
  const { hovered, hoverProps } = useHover();
  const meta = [botName, KIND_LABELS[item.kind], relativeTime(item.createdAt)].filter(Boolean).join(" · ");
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${item.title}, ${meta}`}
      onPress={onPress}
      {...hoverProps}
      style={({ pressed }) => ({
        minHeight: 56,
        paddingVertical: 10,
        paddingHorizontal: 12,
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        backgroundColor: pressed ? colors.surface2 : hovered ? colors.surface1 : colors.surface0,
        borderTopWidth: divider ? 1 : 0,
        borderTopColor: colors.border,
      })}
    >
      <View style={{ width: 28, height: 28, borderRadius: 8, alignItems: "center", justifyContent: "center", backgroundColor: colors.surface1 }}>
        <Icon name={item.kind === "permission" ? "Shield" : item.kind === "proposal" ? "FileText" : "MessageCircle"} size={16} color={colors.foregroundMuted} />
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text numberOfLines={1} style={{ fontSize: ui(14), color: colors.foreground }}>{item.title}</Text>
        <Text numberOfLines={1} style={{ fontSize: ui(12), color: colors.foregroundMuted }}>{meta}</Text>
      </View>
      <Icon name="ChevronRight" size={16} color={colors.foregroundMuted} />
    </Pressable>
  );
}

// 任务与 Gate 共用的只读行，视觉与 PendingRow 保持一致，只是图标与次要文案不同。
function ReadOnlyRow({
  colors,
  icon,
  title,
  meta,
  metaColor,
  divider,
  onPress,
}: {
  colors: Colors;
  icon: "ListChecks" | "MessageSquare";
  title: string;
  meta: string;
  metaColor: string;
  divider: boolean;
  onPress(): void;
}) {
  const { hovered, hoverProps } = useHover();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${title}, ${meta}`}
      onPress={onPress}
      {...hoverProps}
      style={({ pressed }) => ({
        minHeight: 56,
        paddingVertical: 10,
        paddingHorizontal: 12,
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        backgroundColor: pressed ? colors.surface2 : hovered ? colors.surface1 : colors.surface0,
        borderTopWidth: divider ? 1 : 0,
        borderTopColor: colors.border,
      })}
    >
      <View style={{ width: 28, height: 28, borderRadius: 8, alignItems: "center", justifyContent: "center", backgroundColor: colors.surface1 }}>
        <Icon name={icon} size={16} color={colors.foregroundMuted} />
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text numberOfLines={1} style={{ fontSize: ui(14), color: colors.foreground }}>{title}</Text>
        <Text numberOfLines={1} style={{ fontSize: ui(12), color: metaColor }}>{meta}</Text>
      </View>
      <Icon name="ChevronRight" size={16} color={colors.foregroundMuted} />
    </Pressable>
  );
}
