import {
  CODEX_CHATGPT_RESPONSES_URL,
  CODEX_CLIENT_VERSION,
  chatgptModelsUrl,
  chatgptRelayModelsUrl,
  chatgptRelayResponsesUrl,
} from "./codex-oauth";
import { assertAllowedAssistantTransport } from "./transport-policy";

export const CODEX_RESPONSES_URL = "https://api.openai.com/v1/responses";
export const CODEX_PLATFORM_MODELS_URL = "https://api.openai.com/v1/models";

export interface CodexChatMessage {
  content: string;
  role: "assistant" | "user";
}

export interface CodexCompleteInput {
  accountId?: string;
  /** ChatGPT transport only: go through the instance relay (ADR 0026). */
  chatgptRelay?: boolean;
  /** Persisted provider base URL; Codex Platform remains on Responses. */
  baseUrl?: string;
  /** Fallback model ids when listing is unavailable for the provider. */
  defaultModels?: string[];
  instructions: string;
  messages: CodexChatMessage[];
  model?: string;
  /** Persisted provider selection; legacy or unknown values are refused. */
  providerId?: string;
  reasoningEffort?: string;
  serviceTier?: string;
  token: string;
  transport?: "chatgpt" | "platform";
}

export interface CodexTool {
  description: string;
  name: string;
  parameters: Record<string, unknown>;
}

export interface CodexAgentInput extends CodexCompleteInput {
  toolChoice?: "auto" | "required";
  tools?: CodexTool[];
}

export interface CodexFunctionCall {
  arguments: string;
  callId: string;
  name: string;
}

export interface CodexAgentResponse {
  functionCalls: CodexFunctionCall[];
  text: string;
}

export interface CodexReasoningLevel {
  id: string;
  label: string;
}

export interface CodexServiceTier {
  description: string;
  id: string;
  name: string;
}

export interface CodexModelOption {
  defaultReasoningLevel?: string;
  id: string;
  label: string;
  reasoningLevels: CodexReasoningLevel[];
  serviceTiers: CodexServiceTier[];
}

interface CodexOutputText {
  text?: unknown;
  type?: unknown;
}

interface CodexOutputItem {
  arguments?: unknown;
  call_id?: unknown;
  content?: CodexOutputText[];
  id?: unknown;
  name?: unknown;
  role?: unknown;
  type?: unknown;
}

interface CodexResponseBody {
  output?: CodexOutputItem[];
  output_text?: unknown;
}

/** Set by the instance relay on refusals of its own (ADR 0026). */
const RELAY_ERROR_HEADER = "synapse-relay-error";

function relayRefusal(response: Response): Error | undefined {
  if (!response.headers.get(RELAY_ERROR_HEADER)) return undefined;
  if (response.status === 401) {
    return assistantError(
      "Session Synapse expirée : reconnectez-vous à l’instance.",
    );
  }
  if (response.status === 429) {
    return assistantError(
      "Le relais ChatGPT de l’instance est occupé. Réessayez dans un instant.",
    );
  }
  return assistantError(
    "Le relais ChatGPT de l’instance n’a pas pu transmettre la requête.",
  );
}

function assistantError(message: string): Error {
  return new Error(message);
}

function hasObjectJsonArguments(value: unknown): value is string {
  if (typeof value !== "string" || !value.trim()) {
    return false;
  }
  try {
    const parsed: unknown = JSON.parse(value);
    return (
      Boolean(parsed) && typeof parsed === "object" && !Array.isArray(parsed)
    );
  } catch {
    return false;
  }
}

function hasRequiredFunctionCallFields<
  T extends {
    arguments?: unknown;
    call_id?: unknown;
    name?: unknown;
  },
>(
  value: T,
): value is T & {
  arguments: string;
  call_id: string;
  name: string;
} {
  return (
    typeof value.call_id === "string" &&
    Boolean(value.call_id.trim()) &&
    typeof value.name === "string" &&
    Boolean(value.name.trim()) &&
    hasObjectJsonArguments(value.arguments)
  );
}

function rejectMultipleFunctionCalls(
  response: CodexAgentResponse,
): CodexAgentResponse {
  if (response.functionCalls.length > 1) {
    throw assistantError("L’assistant a fourni plusieurs actions.");
  }
  if (response.functionCalls.length > 0 && response.text.trim()) {
    throw assistantError("L’assistant n’a pas pu répondre.");
  }
  return response;
}

function rejectUnofferedFunctionCalls(
  response: CodexAgentResponse,
  tools: CodexTool[] | undefined,
): CodexAgentResponse {
  if (
    tools !== undefined &&
    response.functionCalls.some(
      (functionCall) => !tools.some((tool) => tool.name === functionCall.name),
    )
  ) {
    throw assistantError("L’assistant n’a pas pu répondre.");
  }
  return response;
}

function chatgptHeaders(
  token: string,
  accountId?: string,
  accept = "text/event-stream",
): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: accept,
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    "OpenAI-Beta": "responses=experimental",
    originator: "codex_cli_rs",
    version: CODEX_CLIENT_VERSION,
  };
  if (accountId?.trim()) {
    headers["ChatGPT-Account-ID"] = accountId.trim();
  }
  return headers;
}

function outputItems(body: CodexResponseBody): CodexOutputItem[] {
  if (body.output === undefined) {
    return [];
  }
  if (!Array.isArray(body.output)) {
    throw assistantError("L’assistant n’a pas pu répondre.");
  }
  for (const item of body.output) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw assistantError("L’assistant n’a pas pu répondre.");
    }
    if (
      item.type === "message" &&
      "role" in item &&
      item.role !== "assistant"
    ) {
      throw assistantError("L’assistant n’a pas pu répondre.");
    }
    if (!("content" in item)) {
      continue;
    }
    if (item.type !== "message") {
      throw assistantError("L’assistant n’a pas pu répondre.");
    }
    if (!Array.isArray(item.content)) {
      throw assistantError("L’assistant n’a pas pu répondre.");
    }
    for (const part of item.content) {
      if (!part || typeof part !== "object" || Array.isArray(part)) {
        throw assistantError("L’assistant n’a pas pu répondre.");
      }
      if (part.type === "output_text" && typeof part.text !== "string") {
        throw assistantError("L’assistant n’a pas pu répondre.");
      }
    }
  }
  return body.output;
}

function responseOutputText(body: CodexResponseBody): string | null {
  if (!Object.prototype.hasOwnProperty.call(body, "output_text")) {
    return null;
  }
  if (typeof body.output_text !== "string") {
    throw assistantError("L’assistant n’a pas pu répondre.");
  }
  return body.output_text;
}

function outputText(
  body: CodexResponseBody,
  output: CodexOutputItem[],
): string {
  const responseText = responseOutputText(body);
  if (responseText?.trim()) {
    return responseText;
  }
  const chunks: string[] = [];
  for (const item of output) {
    for (const part of item.content ?? []) {
      if (part.type === "output_text" && typeof part.text === "string") {
        chunks.push(part.text);
      }
    }
  }
  const text = chunks.join("\n").trim();
  return text;
}

function extractFunctionCalls(
  items: CodexOutputItem[] | undefined,
): CodexFunctionCall[] {
  const calls: CodexFunctionCall[] = [];
  for (const item of items ?? []) {
    if (item.type !== "function_call") {
      continue;
    }
    if (!hasRequiredFunctionCallFields(item)) {
      throw assistantError("L’assistant n’a pas pu répondre.");
    }
    calls.push({
      arguments: item.arguments,
      callId: item.call_id,
      name: item.name,
    });
  }
  return calls;
}

function extractAgentResponse(body: CodexResponseBody): CodexAgentResponse {
  const output = outputItems(body);
  return {
    functionCalls: extractFunctionCalls(output),
    text: outputText(body, output),
  };
}

function extractOutputText(body: CodexResponseBody): string {
  const text = outputText(body, outputItems(body));
  if (!text) {
    throw assistantError("L’assistant n’a pas pu répondre.");
  }
  return text;
}

function deltaText(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    "text" in value &&
    typeof (value as { text: unknown }).text === "string"
  ) {
    return (value as { text: string }).text;
  }
  throw assistantError("L’assistant n’a pas pu répondre.");
}

function parseResponsesSse(raw: string): CodexAgentResponse {
  let deltas = "";
  let done = "";
  let completed = "";
  const calls: CodexFunctionCall[] = [];
  const officialReferences: Array<{
    arguments: string;
    itemId: string;
    outputIndex: number;
  }> = [];
  const resolvedOfficialCalls = new Set<string>();
  let sawOfficialPartial = false;

  function finalFunctionCalls(
    item: CodexOutputItem,
    outputIndex: unknown,
  ): CodexFunctionCall[] {
    const finalCalls = extractFunctionCalls([item]);
    if (!sawOfficialPartial || finalCalls.length === 0) {
      return finalCalls;
    }
    if (
      typeof item.id !== "string" ||
      !item.id.trim() ||
      !Number.isInteger(outputIndex) ||
      (outputIndex as number) < 0
    ) {
      throw assistantError("L’assistant n’a pas pu répondre.");
    }
    for (const finalCall of finalCalls) {
      const finalCallKey = JSON.stringify([
        item.id,
        outputIndex,
        finalCall.arguments,
        finalCall.callId,
        finalCall.name,
      ]);
      const referenceIndex = officialReferences.findIndex(
        (reference) =>
          reference.itemId === item.id &&
          reference.outputIndex === outputIndex &&
          reference.arguments === finalCall.arguments,
      );
      if (referenceIndex === -1) {
        if (resolvedOfficialCalls.has(finalCallKey)) {
          continue;
        }
        throw assistantError("L’assistant n’a pas pu répondre.");
      }
      officialReferences.splice(referenceIndex, 1);
      resolvedOfficialCalls.add(finalCallKey);
    }
    return finalCalls;
  }

  for (const block of raw.split(/(?:\r\n|\n|\r)(?:\r\n|\n|\r)+/)) {
    const data = block
      .split(/\r\n|\n|\r/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .join("");
    if (!data || data === "[DONE]") {
      continue;
    }
    let event: {
      delta?: unknown;
      arguments?: unknown;
      call_id?: unknown;
      item?: unknown;
      item_id?: unknown;
      name?: unknown;
      output_index?: unknown;
      output_text?: unknown;
      part?: unknown;
      response?: unknown;
      text?: unknown;
      type?: unknown;
    };
    try {
      const parsedEvent: unknown = JSON.parse(data);
      if (
        !parsedEvent ||
        typeof parsedEvent !== "object" ||
        Array.isArray(parsedEvent)
      ) {
        throw assistantError("L’assistant n’a pas pu répondre.");
      }
      event = parsedEvent as typeof event;
    } catch {
      throw assistantError("L’assistant n’a pas pu répondre.");
    }
    if (
      event.type === "response.failed" ||
      event.type === "response.incomplete"
    ) {
      throw assistantError("L’assistant n’a pas pu répondre.");
    }
    if (event.type === "response.output_text.delta") {
      deltas += deltaText(event.delta);
    }
    if (event.type === "response.output_text.done") {
      if (typeof event.text !== "string") {
        throw assistantError("L’assistant n’a pas pu répondre.");
      }
      done = event.text;
    }
    if (
      event.type === "response.content_part.added" ||
      event.type === "response.content_part.done"
    ) {
      if (
        !event.part ||
        typeof event.part !== "object" ||
        Array.isArray(event.part)
      ) {
        throw assistantError("L’assistant n’a pas pu répondre.");
      }
      const part = event.part as CodexOutputText;
      if (part.type === "output_text") {
        deltas += deltaText(part.text);
      }
    }
    if (event.type === "response.function_call_arguments.done") {
      if (hasRequiredFunctionCallFields(event)) {
        calls.push({
          arguments: event.arguments,
          callId: event.call_id,
          name: event.name,
        });
      } else if (
        event.call_id !== undefined ||
        event.name !== undefined ||
        !hasObjectJsonArguments(event.arguments) ||
        typeof event.item_id !== "string" ||
        !event.item_id.trim() ||
        !Number.isInteger(event.output_index) ||
        (event.output_index as number) < 0
      ) {
        throw assistantError("L’assistant n’a pas pu répondre.");
      } else {
        sawOfficialPartial = true;
        officialReferences.push({
          arguments: event.arguments,
          itemId: event.item_id,
          outputIndex: event.output_index as number,
        });
      }
      // Responses streams identify this event by item_id, not call_id.
      // The completed output item (or response.completed) carries the call id
      // and tool name required before any local action can be executed.
    }
    if (event.type === "response.output_item.added") {
      if (
        !event.item ||
        typeof event.item !== "object" ||
        Array.isArray(event.item)
      ) {
        throw assistantError("L’assistant n’a pas pu répondre.");
      }
      const added = event.item as CodexOutputItem & { status?: unknown };
      if (
        added.type === "function_call" &&
        added.status === "in_progress" &&
        added.arguments === ""
      ) {
        // ChatGPT announces a tool call before streaming its arguments; the
        // done events carry them. Only the identity is checked here.
        if (
          typeof added.call_id !== "string" ||
          !added.call_id.trim() ||
          typeof added.name !== "string" ||
          !added.name.trim()
        ) {
          throw assistantError("L’assistant n’a pas pu répondre.");
        }
      } else {
        extractFunctionCalls(outputItems({ output: [added] }));
      }
    }
    if (event.type === "response.output_item.done") {
      if (
        !event.item ||
        typeof event.item !== "object" ||
        Array.isArray(event.item)
      ) {
        throw assistantError("L’assistant n’a pas pu répondre.");
      }
      const item = event.item as CodexOutputItem;
      const itemResponse = extractAgentResponse({ output: [item] });
      calls.push(...finalFunctionCalls(item, event.output_index));
      done += itemResponse.text;
    }
    if (event.type === "response.completed") {
      let response: CodexAgentResponse | undefined;
      if ("response" in event) {
        if (
          !event.response ||
          typeof event.response !== "object" ||
          Array.isArray(event.response)
        ) {
          throw assistantError("L’assistant n’a pas pu répondre.");
        }
        const body = event.response as CodexResponseBody;
        const output = outputItems(body);
        response = {
          functionCalls: output.flatMap((item, outputIndex) =>
            finalFunctionCalls(item, outputIndex),
          ),
          text: outputText(body, output),
        };
      }
      const eventOutputText = responseOutputText(event);
      if (eventOutputText !== null) {
        completed = eventOutputText;
      } else if (response) {
        completed = response.text;
      }
      if (response) {
        calls.push(...response.functionCalls);
      }
    }
  }
  if (officialReferences.length > 0) {
    throw assistantError("L’assistant n’a pas pu répondre.");
  }
  const text = (completed || done || deltas).trim();
  const responseCalls = calls.filter((call) => {
    const first = calls.find((candidate) => candidate.callId === call.callId);
    if (!first || first === call) {
      return true;
    }
    if (first.name !== call.name || first.arguments !== call.arguments) {
      throw assistantError("L’assistant a fourni plusieurs actions.");
    }
    return false;
  });
  if (!text && responseCalls.length === 0) {
    throw assistantError("L’assistant n’a pas pu répondre.");
  }
  if (
    responseCalls.length > 0 &&
    (completed.trim() || done.trim() || deltas.trim())
  ) {
    throw assistantError("L’assistant n’a pas pu répondre.");
  }
  return { functionCalls: responseCalls, text };
}

function readAgentResponse(
  contentType: string,
  raw: string,
  tools?: CodexTool[],
): CodexAgentResponse {
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    let body: CodexResponseBody;
    try {
      body = JSON.parse(trimmed) as CodexResponseBody;
    } catch {
      throw assistantError("L’assistant n’a pas pu répondre.");
    }
    const response = extractAgentResponse(body);
    if (!response.text && response.functionCalls.length === 0) {
      throw assistantError("L’assistant n’a pas pu répondre.");
    }
    return rejectMultipleFunctionCalls(
      rejectUnofferedFunctionCalls(response, tools),
    );
  }
  const isSse =
    contentType.includes("event-stream") || trimmed.includes("data:");
  if (isSse) {
    return rejectMultipleFunctionCalls(
      rejectUnofferedFunctionCalls(parseResponsesSse(raw), tools),
    );
  }
  throw assistantError("L’assistant n’a pas pu répondre.");
}

function readAssistantText(contentType: string, raw: string): string {
  const text = readAgentResponse(contentType, raw).text;
  if (!text) {
    throw assistantError("L’assistant n’a pas pu répondre.");
  }
  return text;
}

function typedInput(messages: CodexChatMessage[]) {
  return messages.map((message) => ({
    content: [
      {
        text: message.content,
        type: message.role === "assistant" ? "output_text" : "input_text",
      },
    ],
    role: message.role,
    type: "message",
  }));
}

function parseEffortId(value: unknown): string {
  if (typeof value === "string") {
    return value.trim();
  }
  if (value && typeof value === "object" && "effort" in value) {
    return parseEffortId((value as { effort: unknown }).effort);
  }
  return "";
}

function parseReasoningLevels(value: unknown): CodexReasoningLevel[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const seen = new Set<string>();
  const levels: CodexReasoningLevel[] = [];
  for (const item of value) {
    if (typeof item === "string") {
      const id = item.trim();
      if (!id || seen.has(id)) {
        continue;
      }
      seen.add(id);
      levels.push({ id, label: id });
      continue;
    }
    if (!item || typeof item !== "object") {
      continue;
    }
    const record = item as {
      description?: unknown;
      effort?: unknown;
      label?: unknown;
    };
    const id = parseEffortId(record.effort);
    if (!id || seen.has(id)) {
      continue;
    }
    seen.add(id);
    const label =
      typeof record.description === "string" && record.description.trim()
        ? record.description.trim()
        : typeof record.label === "string" && record.label.trim()
          ? record.label.trim()
          : id;
    levels.push({ id, label });
  }
  return levels;
}

function parseServiceTiers(record: {
  additional_speed_tiers?: unknown;
  service_tiers?: unknown;
}): CodexServiceTier[] {
  const seen = new Set<string>();
  const tiers: CodexServiceTier[] = [];
  if (Array.isArray(record.service_tiers)) {
    for (const item of record.service_tiers) {
      if (!item || typeof item !== "object") {
        continue;
      }
      const tier = item as {
        description?: unknown;
        id?: unknown;
        name?: unknown;
      };
      const id = typeof tier.id === "string" ? tier.id.trim() : "";
      if (!id || seen.has(id)) {
        continue;
      }
      seen.add(id);
      tiers.push({
        description:
          typeof tier.description === "string" ? tier.description : "",
        id,
        name:
          typeof tier.name === "string" && tier.name.trim() ? tier.name : id,
      });
    }
  }
  if (Array.isArray(record.additional_speed_tiers)) {
    for (const item of record.additional_speed_tiers) {
      if (typeof item !== "string") {
        continue;
      }
      const id = item.trim();
      if (!id || seen.has(id)) {
        continue;
      }
      seen.add(id);
      tiers.push({ description: "", id, name: id });
    }
  }
  return tiers;
}

export function catalogFastTier(
  model: CodexModelOption | undefined,
): CodexServiceTier | undefined {
  return model?.serviceTiers.find((tier) => {
    const id = tier.id.trim().toLowerCase();
    const name = tier.name.trim().toLowerCase();
    return (
      id === "fast" ||
      id === "priority" ||
      name === "fast" ||
      name === "priority"
    );
  });
}

export function clampReasoningEffort(
  model: CodexModelOption | undefined,
  current: string,
): string {
  const levels = model?.reasoningLevels ?? [];
  if (levels.some((level) => level.id === current)) {
    return current;
  }
  const fallback = model?.defaultReasoningLevel?.trim() ?? "";
  if (fallback && levels.some((level) => level.id === fallback)) {
    return fallback;
  }
  return levels[0]?.id ?? "";
}

function supportsCatalogVersion(minimum: unknown): boolean {
  if (minimum === undefined || minimum === null) return true;
  if (typeof minimum !== "string" || !/^\d+\.\d+\.\d+$/.test(minimum)) {
    return false;
  }
  const required = minimum.split(".").map(Number);
  const current = CODEX_CLIENT_VERSION.split(".").map(Number);
  for (let index = 0; index < 3; index++) {
    if (current[index]! > required[index]!) return true;
    if (current[index]! < required[index]!) return false;
  }
  return true;
}

function modelLabel(id: string, displayName?: string): string {
  if (displayName?.trim()) {
    return displayName.trim();
  }
  return id
    .replace(/^gpt-/i, "GPT-")
    .replace(/-codex\b/i, " Codex")
    .replace(/-mini\b/i, " mini")
    .replace(/-sol\b/i, " Sol")
    .replace(/-terra\b/i, " Terra")
    .replace(/-luna\b/i, " Luna");
}

function collectModelRows(value: unknown, into: unknown[]): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      collectModelRows(item, into);
    }
    return;
  }
  if (!value || typeof value !== "object") {
    return;
  }
  const record = value as {
    data?: unknown;
    display_name?: unknown;
    id?: unknown;
    models?: unknown;
    name?: unknown;
    slug?: unknown;
    title?: unknown;
  };
  if (typeof record.slug === "string" || typeof record.id === "string") {
    into.push(record);
  }
  if (record.models !== undefined) {
    collectModelRows(record.models, into);
  }
  if (record.data !== undefined) {
    collectModelRows(record.data, into);
  }
}

function parseModelList(body: unknown): CodexModelOption[] {
  const rows: unknown[] = [];
  collectModelRows(body, rows);
  const seen = new Set<string>();
  const models: Array<CodexModelOption & { priority: number }> = [];
  for (const row of rows) {
    if (typeof row === "string") {
      const trimmed = row.trim();
      if (!trimmed || seen.has(trimmed)) {
        continue;
      }
      seen.add(trimmed);
      models.push({
        id: trimmed,
        label: modelLabel(trimmed),
        priority: 99,
        reasoningLevels: [],
        serviceTiers: [],
      });
      continue;
    }
    if (!row || typeof row !== "object") {
      continue;
    }
    const record = row as {
      additional_speed_tiers?: unknown;
      default_reasoning_level?: unknown;
      display_name?: unknown;
      id?: unknown;
      minimal_client_version?: unknown;
      name?: unknown;
      priority?: unknown;
      service_tiers?: unknown;
      slug?: unknown;
      supported_reasoning_levels?: unknown;
      title?: unknown;
      visibility?: unknown;
    };
    if (
      record.visibility === "none" ||
      record.visibility === "hide" ||
      !supportsCatalogVersion(record.minimal_client_version)
    ) {
      continue;
    }
    const id = String(record.slug ?? record.id ?? record.name ?? "").trim();
    if (!id || seen.has(id)) {
      continue;
    }
    seen.add(id);
    const displayName =
      typeof record.display_name === "string"
        ? record.display_name
        : typeof record.title === "string"
          ? record.title
          : undefined;
    const defaultReasoningLevel = parseEffortId(record.default_reasoning_level);
    models.push({
      ...(defaultReasoningLevel ? { defaultReasoningLevel } : {}),
      id,
      label: modelLabel(id, displayName),
      priority: typeof record.priority === "number" ? record.priority : 99,
      reasoningLevels: parseReasoningLevels(record.supported_reasoning_levels),
      serviceTiers: parseServiceTiers(record),
    });
  }
  return models
    .sort((left, right) => {
      const delta = left.priority - right.priority;
      if (delta !== 0) {
        return delta;
      }
      return left.label.localeCompare(right.label, "fr");
    })
    .map(({ priority: _priority, ...model }) => model);
}

export async function listCodexModels(input: {
  accountId?: string;
  /** ChatGPT transport only: go through the instance relay (ADR 0026). */
  chatgptRelay?: boolean;
  baseUrl?: string;
  defaultModels?: string[];
  providerId?: string;
  token: string;
  transport?: "chatgpt" | "platform";
}): Promise<CodexModelOption[]> {
  const chatgpt = input.transport === "chatgpt";
  const modelsUrl = input.baseUrl ? `${input.baseUrl}/models` : undefined;
  const relay = chatgpt && input.chatgptRelay === true;
  const requestUrl =
    modelsUrl ??
    (chatgpt
      ? relay
        ? (chatgptRelayModelsUrl() ?? "")
        : chatgptModelsUrl()
      : CODEX_PLATFORM_MODELS_URL);
  assertAllowedAssistantTransport(
    chatgpt ? "chatgpt" : (input.providerId ?? "codex"),
    requestUrl,
  );
  const token = input.token.trim();
  if (!token) {
    throw assistantError("Clé ou jeton de l’assistant manquant.");
  }
  let response: Response | undefined;
  if (modelsUrl) {
    try {
      response = await fetch(modelsUrl, {
        headers: { Authorization: `Bearer ${token}` },
        method: "GET",
      });
    } catch {
      response = undefined;
    }
  } else {
    try {
      response = await fetch(requestUrl, {
        ...(relay ? { credentials: "same-origin" as const } : {}),
        headers: chatgpt
          ? chatgptHeaders(token, input.accountId, "application/json")
          : { Authorization: `Bearer ${token}` },
        method: "GET",
      });
    } catch {
      throw assistantError("Impossible de lister les modèles.");
    }
  }
  if (relay && response && !response.ok) {
    const refusal = relayRefusal(response);
    if (refusal) throw refusal;
  }
  let models: CodexModelOption[] = [];
  if (response?.ok) {
    try {
      models = parseModelList(await response.json());
    } catch {
      models = [];
    }
  }
  if (models.length === 0) {
    const fallback = (input.defaultModels ?? [])
      .map((id) => id.trim())
      .filter(Boolean)
      .map((id) => ({
        id,
        label: modelLabel(id),
        priority: 99,
        reasoningLevels: [],
        serviceTiers: [],
      }));
    if (fallback.length === 0) {
      throw assistantError("Aucun modèle n’est disponible pour l’assistant.");
    }
    return fallback;
  }
  return models;
}

export async function completeCodexAgent(
  input: CodexAgentInput,
): Promise<CodexAgentResponse> {
  const chatgpt = input.transport === "chatgpt";
  const platformResponses =
    !chatgpt &&
    (!input.baseUrl ||
      (input.providerId === "codex" &&
        input.baseUrl === "https://api.openai.com/v1"));
  const requestUrl = platformResponses
    ? CODEX_RESPONSES_URL
    : chatgpt
      ? input.chatgptRelay === true
        ? (chatgptRelayResponsesUrl() ?? "")
        : CODEX_CHATGPT_RESPONSES_URL
      : `${input.baseUrl}/chat/completions`;
  assertAllowedAssistantTransport(
    chatgpt ? "chatgpt" : (input.providerId ?? "codex"),
    requestUrl,
  );
  const token = input.token.trim();
  if (!token) {
    throw assistantError("Clé ou jeton de l’assistant manquant.");
  }
  const messages = input.messages.filter((message) => message.content.trim());
  if (messages.length === 0) {
    throw assistantError("Message vide.");
  }

  const model = input.model?.trim();
  if (!model) {
    throw assistantError("Choisissez un modèle pour l’assistant.");
  }

  if (input.baseUrl && !platformResponses && !chatgpt) {
    return rejectUnofferedFunctionCalls(
      await completeChatCompletionsAgent(input),
      input.tools,
    );
  }
  const payload: Record<string, unknown> = {
    input: chatgpt
      ? typedInput(messages)
      : messages.map((message) => ({
          content: message.content,
          role: message.role,
        })),
    instructions: input.instructions,
    model,
    store: false,
  };
  const reasoningEffort = input.reasoningEffort?.trim();
  if (reasoningEffort) {
    payload.reasoning = { effort: reasoningEffort };
  }
  const serviceTier = input.serviceTier?.trim();
  if (serviceTier) {
    payload.service_tier = serviceTier;
  }
  if (input.tools?.length) {
    payload.tools = input.tools.map((tool) => ({
      ...tool,
      strict: true,
      type: "function",
    }));
    payload.parallel_tool_calls = false;
    payload.tool_choice = input.toolChoice ?? "auto";
  }
  if (chatgpt) {
    payload.stream = true;
  }

  const headers = chatgpt
    ? chatgptHeaders(token, input.accountId)
    : {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      };

  let response: Response;
  try {
    response = await fetch(requestUrl, {
      body: JSON.stringify(payload),
      ...(chatgpt && input.chatgptRelay === true
        ? { credentials: "same-origin" as const }
        : {}),
      headers,
      method: "POST",
    });
  } catch {
    throw assistantError("Impossible de joindre l’assistant.");
  }

  if (chatgpt && input.chatgptRelay === true && !response.ok) {
    const refusal = relayRefusal(response);
    if (refusal) throw refusal;
  }
  if (response.status === 401 || response.status === 403) {
    throw assistantError("Clé ou jeton refusé par le fournisseur.");
  }
  if (response.status === 429) {
    throw assistantError("Quota du fournisseur dépassé.");
  }
  if (!response.ok) {
    throw assistantError(
      response.status === 400
        ? "Le fournisseur a refusé la requête. Vérifiez le modèle."
        : "L’assistant n’a pas pu répondre.",
    );
  }

  try {
    const raw = await response.text();
    return rejectUnofferedFunctionCalls(
      readAgentResponse(
        response.headers.get("content-type") ?? "",
        raw,
        input.tools,
      ),
      input.tools,
    );
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("L’assistant")) {
      throw error;
    }
    if (error instanceof Error && error.message.startsWith("Codex")) {
      throw error;
    }
    throw assistantError("L’assistant n’a pas pu répondre.");
  }
}

export async function completeCodexChat(
  input: CodexCompleteInput,
): Promise<string> {
  const response = await completeCodexAgent(input);
  if (response.functionCalls.length > 0 || !response.text) {
    throw assistantError("L’assistant n’a pas pu répondre.");
  }
  return response.text;
}

interface ChatCompletionsToolCall {
  function?: { arguments?: unknown; name?: unknown };
  id?: unknown;
  type?: unknown;
}

interface ChatCompletionsChoice {
  message?: {
    content?: unknown;
    refusal?: unknown;
    role?: unknown;
    tool_calls?: unknown;
  };
}

function extractChatCompletionsFunctionCalls(
  toolCalls: unknown,
): CodexFunctionCall[] {
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) {
    throw assistantError("L’assistant n’a pas pu répondre.");
  }
  return toolCalls.map((call) => {
    if (!call || typeof call !== "object" || Array.isArray(call)) {
      throw assistantError("L’assistant n’a pas pu répondre.");
    }
    const toolCall = call as ChatCompletionsToolCall;
    const fn = toolCall.function;
    if (
      typeof toolCall.type !== "string" ||
      toolCall.type !== "function" ||
      !fn ||
      typeof fn !== "object" ||
      Array.isArray(fn) ||
      typeof toolCall.id !== "string" ||
      !toolCall.id.trim() ||
      typeof fn.name !== "string" ||
      !fn.name.trim() ||
      !hasObjectJsonArguments(fn.arguments)
    ) {
      throw assistantError("L’assistant n’a pas pu répondre.");
    }
    return { arguments: fn.arguments, callId: toolCall.id, name: fn.name };
  });
}

/**
 * Agent completion against any OpenAI-compatible /chat/completions endpoint
 * (GLM, DeepSeek, Mistral, OpenRouter, self-hosted gateways…).
 */
async function completeChatCompletionsAgent(
  input: CodexAgentInput,
): Promise<CodexAgentResponse> {
  const messages: Array<{ content: string; role: string }> = [
    { content: input.instructions, role: "system" },
    ...input.messages.map((message) => ({
      content: message.content,
      role: message.role,
    })),
  ];
  const payload: Record<string, unknown> = {
    messages,
    model: input.model,
  };
  if (input.tools?.length) {
    payload.tools = input.tools.map((tool) => ({
      function: {
        description: tool.description,
        name: tool.name,
        parameters: tool.parameters,
      },
      type: "function",
    }));
    payload.tool_choice = input.toolChoice ?? "auto";
    // Mirror the Responses path: one write action per turn, never a
    // parallel fan-out the agent loop cannot attribute.
    payload.parallel_tool_calls = false;
  }

  let response: Response;
  try {
    response = await fetch(`${input.baseUrl}/chat/completions`, {
      body: JSON.stringify(payload),
      headers: {
        Authorization: `Bearer ${input.token.trim()}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    });
  } catch {
    throw assistantError("Impossible de joindre le fournisseur IA.");
  }
  if (response.status === 401 || response.status === 403) {
    throw assistantError("Clé API refusée par le fournisseur.");
  }
  if (response.status === 429) {
    throw assistantError("Quota du fournisseur dépassé.");
  }
  if (!response.ok) {
    throw assistantError(
      response.status === 400 || response.status === 404
        ? "Le fournisseur a refusé la requête. Vérifiez l’URL et le modèle."
        : "L’assistant n’a pas pu répondre.",
    );
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw assistantError("L’assistant n’a pas pu répondre.");
  }
  const choices =
    body && typeof body === "object"
      ? (body as { choices?: unknown }).choices
      : undefined;
  if (!Array.isArray(choices) || choices.length !== 1) {
    throw assistantError("L’assistant n’a pas pu répondre.");
  }
  const choice = choices[0];
  if (!choice || typeof choice !== "object" || Array.isArray(choice)) {
    throw assistantError("L’assistant n’a pas pu répondre.");
  }
  const message = (choice as ChatCompletionsChoice).message;
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    throw assistantError("L’assistant n’a pas pu répondre.");
  }
  if (message.role !== "assistant") {
    throw assistantError("L’assistant n’a pas pu répondre.");
  }
  if (
    "content" in message &&
    message.content !== null &&
    typeof message.content !== "string"
  ) {
    throw assistantError("L’assistant n’a pas pu répondre.");
  }
  if ("refusal" in message && message.refusal !== null) {
    throw assistantError("L’assistant n’a pas pu répondre.");
  }
  const text = typeof message.content === "string" ? message.content : "";
  const toolCalls = message.tool_calls;
  const functionCalls =
    toolCalls === undefined
      ? []
      : extractChatCompletionsFunctionCalls(toolCalls);
  if (functionCalls.length === 0 && !text.trim()) {
    throw assistantError("L’assistant n’a pas pu répondre.");
  }
  if (functionCalls.length > 0 && text.trim()) {
    throw assistantError("L’assistant n’a pas pu répondre.");
  }
  return rejectMultipleFunctionCalls({ functionCalls, text });
}
