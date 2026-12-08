// @ts-expect-error Node's test-only fs types are not part of the web bundle.
import { readFileSync } from "node:fs";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  CODEX_PLATFORM_MODELS_URL,
  CODEX_RESPONSES_URL,
  completeCodexAgent,
  completeCodexChat,
  listCodexModels,
} from "./codex-client";
import { CODEX_CLIENT_VERSION } from "./codex-oauth";
import { assertAllowedAssistantTransport } from "./transport-policy";

const token = "sk-test-secret-token-do-not-leak";

describe("completeCodexChat", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each([
    { baseUrl: "https://open.bigmodel.cn/api/paas/v4", providerId: "glm" },
    { baseUrl: "https://api.deepseek.com/v1", providerId: "deepseek" },
    { baseUrl: "https://api.mistral.ai/v1", providerId: "mistral" },
    { baseUrl: "https://openrouter.ai/api/v1", providerId: "openrouter" },
    { baseUrl: "https://unknown.example/v1", providerId: "custom" },
    { baseUrl: "https://api.openai.com/v1/unknown", providerId: "codex" },
    { baseUrl: "https://unknown.example/v1", providerId: undefined },
    { baseUrl: "http://api.openai.com/v1", providerId: "codex" },
  ])(
    "refuses the unavailable $providerId transport before payload construction or fetch",
    async ({ baseUrl, providerId }) => {
      const fetchSpy = vi.fn();
      const stringifySpy = vi.spyOn(JSON, "stringify");
      vi.stubGlobal("fetch", fetchSpy);

      await expect(
        completeCodexChat({
          baseUrl,
          instructions: "Le contenu de coffre ne doit pas quitter l’appareil.",
          messages: [
            { content: "Ne construisez pas ce payload.", role: "user" },
          ],
          model: "test-model",
          providerId,
          token,
        } as Parameters<typeof completeCodexChat>[0] & { providerId: string }),
      ).rejects.toThrow("n’est pas autorisée");

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(stringifySpy).not.toHaveBeenCalled();
    },
  );

  it("keeps the stored Codex Platform base URL on Responses and models routes", async () => {
    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ output_text: "Réponse Platform." }), {
          headers: { "content-type": "application/json" },
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ data: [{ id: "gpt-5.6-luna" }] }), {
          headers: { "content-type": "application/json" },
          status: 200,
        }),
      );
    vi.stubGlobal("fetch", fetchSpy);

    await expect(
      completeCodexAgent({
        baseUrl: "https://api.openai.com/v1",
        instructions: "Rédige du Markdown.",
        messages: [{ content: "Reformule ceci.", role: "user" }],
        model: "gpt-5.6-luna",
        providerId: "codex",
        token,
      }),
    ).resolves.toEqual({ functionCalls: [], text: "Réponse Platform." });

    await expect(
      listCodexModels({
        baseUrl: "https://api.openai.com/v1",
        providerId: "codex",
        token,
      }),
    ).resolves.toEqual([expect.objectContaining({ id: "gpt-5.6-luna" })]);

    expect(fetchSpy).toHaveBeenNthCalledWith(
      1,
      CODEX_RESPONSES_URL,
      expect.objectContaining({ method: "POST" }),
    );
    expect(fetchSpy).toHaveBeenNthCalledWith(
      2,
      CODEX_PLATFORM_MODELS_URL,
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("keeps all delivered web CSP connect-src values identical and explicit", () => {
    const files = ["index.html", "nginx.conf", "../../infra/caddy/Caddyfile"];
    const policies = files.flatMap((file) =>
      [...readFileSync(file, "utf8").matchAll(/connect-src ([^;"]+)/gu)].map(
        (match) => match[1]?.trim(),
      ),
    );

    expect(policies).not.toHaveLength(0);
    expect(policies).toEqual(
      Array(policies.length).fill(
        "'self' https://api.openai.com https://auth.openai.com https://chatgpt.com",
      ),
    );
  });

  it("posts to the Codex Responses API without storing the conversation", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ output_text: "Note reformulée." }), {
          headers: { "content-type": "application/json" },
          status: 200,
        }),
      ),
    );

    await expect(
      completeCodexChat({
        instructions: "Rédige du Markdown.",
        messages: [{ content: "Reformule ceci.", role: "user" }],
        model: "gpt-5.6-luna",
        token,
      }),
    ).resolves.toBe("Note reformulée.");

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(
      CODEX_RESPONSES_URL,
      expect.objectContaining({
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        method: "POST",
      }),
    );
    const body = JSON.parse(
      String(vi.mocked(fetch).mock.calls[0]?.[1]?.body),
    ) as {
      input: unknown;
      instructions: string;
      model: string;
      store: boolean;
    };
    expect(body.model).toBe("gpt-5.6-luna");
    expect(body.store).toBe(false);
    expect(body.instructions).toBe("Rédige du Markdown.");
    expect(body.input).toEqual([{ content: "Reformule ceci.", role: "user" }]);
    expect(body).not.toHaveProperty("reasoning");
    expect(body).not.toHaveProperty("service_tier");
  });

  it("reads a JSON Responses text containing the literal SSE marker", async () => {
    const outputText =
      "Le texte contient littéralement data: sans être un flux.";
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ output_text: outputText }), {
          headers: { "content-type": "application/json" },
          status: 200,
        }),
      ),
    );

    await expect(
      completeCodexChat({
        instructions: "Rédige du Markdown.",
        messages: [{ content: "Réponds.", role: "user" }],
        model: "gpt-5.6-luna",
        token,
      }),
    ).resolves.toBe(outputText);
  });

  it("rejects a malformed JSON body containing an SSE marker without leaking it", async () => {
    const noteFragment = "fragment-de-note-confidentiel";
    vi.spyOn(JSON, "parse").mockImplementationOnce(() => {
      throw new Error(`L’assistant ${noteFragment} data:`);
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(`{"output_text":"${noteFragment} data:`, {
          headers: { "content-type": "application/json" },
          status: 200,
        }),
      ),
    );

    const error = await completeCodexChat({
      instructions: "Rédige du Markdown.",
      messages: [{ content: "Réponds.", role: "user" }],
      model: "gpt-5.6-luna",
      token,
    }).catch((reason: unknown) => reason);

    expect(error).toMatchObject({
      message: "L’assistant n’a pas pu répondre.",
    });
    expect(String(error)).not.toContain(noteFragment);
    expect(String(error)).not.toContain("data:");
  });

  it("reads assistant text from typed output items when output_text is absent", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            output: [
              {
                content: [{ text: "Brouillon.", type: "output_text" }],
                role: "assistant",
                type: "message",
              },
            ],
          }),
          { status: 200 },
        ),
      ),
    );

    await expect(
      completeCodexChat({
        instructions: "x",
        messages: [{ content: "y", role: "user" }],
        model: "gpt-5.3-codex",
        token,
      }),
    ).resolves.toBe("Brouillon.");
  });

  it("returns a structured local tool call instead of treating it as note text", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            output: [
              {
                arguments: JSON.stringify({
                  markdown: "# Note modifiée\n\nContenu.",
                  note_id: "note-1",
                }),
                call_id: "call-1",
                name: "replace_linked_note",
                type: "function_call",
              },
            ],
          }),
          { status: 200 },
        ),
      ),
    );

    await expect(
      completeCodexAgent({
        instructions: "Utilise un outil local.",
        messages: [{ content: "Modifie la note liée.", role: "user" }],
        model: "gpt-5.6-luna",
        token,
        toolChoice: "required",
        tools: [
          {
            description: "Remplace une note liée.",
            name: "replace_linked_note",
            parameters: {
              additionalProperties: false,
              properties: {
                markdown: { type: "string" },
                note_id: { type: "string" },
              },
              required: ["note_id", "markdown"],
              type: "object",
            },
          },
        ],
      }),
    ).resolves.toEqual({
      functionCalls: [
        {
          arguments:
            '{"markdown":"# Note modifiée\\n\\nContenu.","note_id":"note-1"}',
          callId: "call-1",
          name: "replace_linked_note",
        },
      ],
      text: "",
    });

    const body = JSON.parse(
      String(vi.mocked(fetch).mock.calls[0]?.[1]?.body),
    ) as { tool_choice?: unknown; tools?: unknown };
    expect(body.tool_choice).toBe("required");
    expect(body.tools).toEqual([
      {
        description: "Remplace une note liée.",
        name: "replace_linked_note",
        parameters: expect.objectContaining({
          additionalProperties: false,
          required: ["note_id", "markdown"],
        }),
        strict: true,
        type: "function",
      },
    ]);
  });

  it.each([
    {
      label: "a JSON Responses body",
      response: new Response(
        JSON.stringify({
          output: [
            {
              content: [
                {
                  text: "Fournisseur: contenu texte à ne jamais exécuter.",
                  type: "output_text",
                },
              ],
              role: "assistant",
              type: "message",
            },
            {
              arguments: '{"markdown":"# Brouillon"}',
              call_id: "call-mixed-json",
              name: "create_note",
              type: "function_call",
            },
          ],
        }),
        { headers: { "content-type": "application/json" }, status: 200 },
      ),
    },
    {
      label: "streamed Responses text deltas",
      response: new Response(
        [
          {
            delta: "Fournisseur: contenu texte à ne jamais exécuter.",
            type: "response.output_text.delta",
          },
          {
            arguments: '{"markdown":"# Brouillon"}',
            call_id: "call-mixed-sse",
            name: "create_note",
            type: "response.function_call_arguments.done",
          },
        ]
          .map((event) => `data: ${JSON.stringify(event)}`)
          .join("\n\n"),
        { headers: { "content-type": "text/event-stream" }, status: 200 },
      ),
    },
    {
      label: "a completed streamed Responses response",
      response: new Response(
        `data: ${JSON.stringify({
          response: {
            output: [
              {
                arguments: '{"markdown":"# Brouillon"}',
                call_id: "call-mixed-completed",
                name: "create_note",
                type: "function_call",
              },
            ],
            output_text: "Fournisseur: contenu texte à ne jamais exécuter.",
          },
          type: "response.completed",
        })}\n\n`,
        { headers: { "content-type": "text/event-stream" }, status: 200 },
      ),
    },
  ])(
    "rejects text mixed with a valid local tool call from $label without exposing provider text",
    async ({ response }) => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));

      const error = await completeCodexAgent({
        instructions: "Utilise un outil local.",
        messages: [{ content: "Crée une note.", role: "user" }],
        model: "gpt-5.6-luna",
        token,
        toolChoice: "required",
      }).catch((reason: unknown) => reason);

      expect(error).toMatchObject({
        message: "L’assistant n’a pas pu répondre.",
      });
      expect(String(error)).not.toContain(
        "Fournisseur: contenu texte à ne jamais exécuter.",
      );
    },
  );

  it("rejects completed streamed text mixed with a valid local tool call without exposing provider text", async () => {
    const providerText = "Texte final fournisseur à ne jamais exécuter.";
    const response = new Response(
      [
        { text: providerText, type: "response.output_text.done" },
        {
          arguments: '{"markdown":"# Brouillon"}',
          call_id: "call-mixed-output-text-done",
          name: "create_note",
          type: "response.function_call_arguments.done",
        },
      ]
        .map((event) => `data: ${JSON.stringify(event)}`)
        .join("\n\n"),
      { headers: { "content-type": "text/event-stream" }, status: 200 },
    );
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));

    const error = await completeCodexAgent({
      instructions: "Utilise un outil local.",
      messages: [{ content: "Crée une note.", role: "user" }],
      model: "gpt-5.6-luna",
      token,
      toolChoice: "required",
    }).catch((reason: unknown) => reason);

    expect(error).toMatchObject({
      message: "L’assistant n’a pas pu répondre.",
    });
    const serialized = JSON.stringify(
      error,
      Object.getOwnPropertyNames(error as Error),
    );
    expect(String(error)).not.toContain(providerText);
    expect(serialized).not.toContain(providerText);
  });

  it.each([
    { label: "null", outputText: null },
    { label: "number", outputText: 42 },
    { label: "boolean", outputText: false },
    {
      label: "object",
      outputText: { providerPayload: "Fournisseur: output_text non textuel." },
    },
    {
      label: "array",
      outputText: ["Fournisseur: output_text non textuel."],
    },
  ])(
    "rejects a $label Responses output_text in every Responses flow before returning a local tool call",
    async ({ outputText }) => {
      const providerPayload = "Fournisseur: output_text non textuel.";
      const functionCall = {
        arguments: '{"markdown":"# Brouillon"}',
        call_id: "call-before-malformed-output-text",
        name: "create_note",
        type: "function_call",
      };
      const responses = [
        new Response(
          JSON.stringify({ output: [functionCall], output_text: outputText }),
          { headers: { "content-type": "application/json" }, status: 200 },
        ),
        new Response(
          [
            { ...functionCall, type: "response.function_call_arguments.done" },
            { output_text: outputText, type: "response.completed" },
          ]
            .map((event) => `data: ${JSON.stringify(event)}`)
            .join("\n\n"),
          { headers: { "content-type": "text/event-stream" }, status: 200 },
        ),
        new Response(
          [
            { ...functionCall, type: "response.function_call_arguments.done" },
            {
              response: { output: [functionCall], output_text: outputText },
              type: "response.completed",
            },
          ]
            .map((event) => `data: ${JSON.stringify(event)}`)
            .join("\n\n"),
          { headers: { "content-type": "text/event-stream" }, status: 200 },
        ),
      ];

      for (const response of responses) {
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));

        const error = await completeCodexAgent({
          instructions: "Utilise un outil local.",
          messages: [{ content: "Crée une note.", role: "user" }],
          model: "gpt-5.6-luna",
          token,
          toolChoice: "required",
        }).catch((reason: unknown) => reason);

        expect(error).toMatchObject({
          message: "L’assistant n’a pas pu répondre.",
        });
        const serialized = JSON.stringify(
          error,
          Object.getOwnPropertyNames(error as Error),
        );
        expect(String(error)).not.toContain(providerPayload);
        expect(serialized).not.toContain(providerPayload);
      }
    },
  );

  it.each([
    { label: "object", output: {} },
    { label: "null", output: null },
    { label: "string", output: "not-an-output-array" },
  ])(
    "rejects a JSON Responses $label output before returning an agent response",
    async ({ output }) => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response(
            JSON.stringify({ output, output_text: "Ignore this." }),
            {
              headers: { "content-type": "application/json" },
              status: 200,
            },
          ),
        ),
      );

      await expect(
        completeCodexAgent({
          instructions: "Utilise un outil local.",
          messages: [{ content: "Crée une note.", role: "user" }],
          model: "gpt-5.6-luna",
          token,
          toolChoice: "required",
        }),
      ).rejects.toThrow("L’assistant n’a pas pu répondre.");
    },
  );

  it.each([
    { label: "object", output: {} },
    { label: "null", output: null },
    { label: "string", output: "not-an-output-array" },
  ])(
    "rejects a completed SSE Responses $label output after a valid local tool call",
    async ({ output }) => {
      const validCall = {
        arguments: '{"markdown":"# Brouillon"}',
        call_id: "call-before-malformed-completed-output",
        name: "create_note",
        type: "response.function_call_arguments.done",
      };
      const completed = {
        response: { output, output_text: "Ignore this." },
        type: "response.completed",
      };
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockResolvedValue(
            new Response(
              [validCall, completed]
                .map((event) => `data: ${JSON.stringify(event)}`)
                .join("\n\n"),
              { headers: { "content-type": "text/event-stream" }, status: 200 },
            ),
          ),
      );

      await expect(
        completeCodexAgent({
          instructions: "Utilise un outil local.",
          messages: [{ content: "Crée une note.", role: "user" }],
          model: "gpt-5.6-luna",
          token,
          toolChoice: "required",
        }),
      ).rejects.toThrow("L’assistant n’a pas pu répondre.");
    },
  );

  it("accepts array Responses output in JSON and response.completed SSE flows", async () => {
    const functionCall = {
      arguments: '{"markdown":"# Brouillon"}',
      call_id: "call-valid-array-output",
      name: "create_note",
      type: "function_call",
    };
    const responses = [
      new Response(
        JSON.stringify({
          output: [
            {
              content: [{ text: "Brouillon JSON.", type: "output_text" }],
              role: "assistant",
              type: "message",
            },
          ],
        }),
        { headers: { "content-type": "application/json" }, status: 200 },
      ),
      new Response(
        `data: ${JSON.stringify({
          response: { output: [functionCall] },
          type: "response.completed",
        })}\n\n`,
        { headers: { "content-type": "text/event-stream" }, status: 200 },
      ),
    ];

    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(responses[0]));
    await expect(
      completeCodexAgent({
        instructions: "Utilise un outil local.",
        messages: [{ content: "Rédige.", role: "user" }],
        model: "gpt-5.6-luna",
        token,
      }),
    ).resolves.toEqual({ functionCalls: [], text: "Brouillon JSON." });

    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(responses[1]));
    await expect(
      completeCodexAgent({
        instructions: "Utilise un outil local.",
        messages: [{ content: "Crée une note.", role: "user" }],
        model: "gpt-5.6-luna",
        token,
        toolChoice: "required",
      }),
    ).resolves.toEqual({
      functionCalls: [
        {
          arguments: '{"markdown":"# Brouillon"}',
          callId: "call-valid-array-output",
          name: "create_note",
        },
      ],
      text: "",
    });
  });

  it.each([
    {
      event: (providerText: string) => ({
        item: {
          content: [{ text: providerText, type: "output_text" }],
          role: "assistant",
          type: "message",
        },
        type: "response.output_item.done",
      }),
      label: "output_item.done",
    },
    {
      event: (providerText: string) => ({
        text: providerText,
        type: "response.output_text.done",
      }),
      label: "output_text.done",
    },
    {
      event: (providerText: string) => ({
        part: { text: providerText, type: "output_text" },
        type: "response.content_part.added",
      }),
      label: "content_part.added",
    },
    {
      event: (providerText: string) => ({
        part: { text: providerText, type: "output_text" },
        type: "response.content_part.done",
      }),
      label: "content_part.done",
    },
    {
      event: (providerText: string) => ({
        response: {
          output: [
            {
              content: [{ text: providerText, type: "output_text" }],
              role: "assistant",
              type: "message",
            },
          ],
        },
        type: "response.completed",
      }),
      label: "completed",
    },
  ])(
    "rejects streamed Responses $label text alongside an authorized local action without exposing it",
    async ({ event }) => {
      const providerText =
        "Fournisseur: texte à ne jamais exécuter ni divulguer.";
      const functionCall = {
        arguments: '{"markdown":"# Brouillon"}',
        call_id: "call-mixed-streamed-provider-text",
        name: "create_note",
        type: "response.function_call_arguments.done",
      };
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockResolvedValue(
            new Response(
              [functionCall, event(providerText)]
                .map((item) => `data: ${JSON.stringify(item)}`)
                .join("\n\n"),
              { headers: { "content-type": "text/event-stream" }, status: 200 },
            ),
          ),
      );

      const error = await completeCodexAgent({
        instructions: "Utilise un outil local.",
        messages: [{ content: "Crée une note.", role: "user" }],
        model: "gpt-5.6-luna",
        token,
        toolChoice: "required",
        tools: [
          {
            description: "Crée une note.",
            name: "create_note",
            parameters: { type: "object" },
          },
        ],
      }).catch((reason: unknown) => reason);

      expect(error).toMatchObject({
        message: "L’assistant n’a pas pu répondre.",
      });
      const serialized = JSON.stringify(
        error,
        Object.getOwnPropertyNames(error as Error),
      );
      expect(String(error)).not.toContain(providerText);
      expect(serialized).not.toContain(providerText);
    },
  );

  it.each([
    { item: null, label: "null" },
    { item: "not-an-output-item", label: "string" },
    { item: 42, label: "number" },
    { item: [], label: "array" },
  ])(
    "rejects a JSON or completed SSE Responses $label output item before returning a local tool call",
    async ({ item }) => {
      const validCall = {
        arguments: '{"markdown":"# Brouillon"}',
        call_id: "call-after-malformed-output-item",
        name: "create_note",
        type: "function_call",
      };
      const responses = [
        new Response(JSON.stringify({ output: [item, validCall] }), {
          headers: { "content-type": "application/json" },
          status: 200,
        }),
        new Response(
          `data: ${JSON.stringify({
            response: { output: [item, validCall] },
            type: "response.completed",
          })}\n\n`,
          { headers: { "content-type": "text/event-stream" }, status: 200 },
        ),
      ];

      for (const response of responses) {
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));

        await expect(
          completeCodexAgent({
            instructions: "Utilise un outil local.",
            messages: [{ content: "Crée une note.", role: "user" }],
            model: "gpt-5.6-luna",
            token,
            toolChoice: "required",
          }),
        ).rejects.toMatchObject({
          message: "L’assistant n’a pas pu répondre.",
        });
      }
    },
  );

  it.each([
    {
      label: "a JSON Responses body",
      response: (item: object) =>
        new Response(JSON.stringify({ output: [item] }), {
          headers: { "content-type": "application/json" },
          status: 200,
        }),
    },
    {
      label: "a response.output_item.done event",
      response: (item: object) =>
        new Response(
          `data: ${JSON.stringify({
            item,
            type: "response.output_item.done",
          })}\n\n`,
          { headers: { "content-type": "text/event-stream" }, status: 200 },
        ),
    },
    {
      label: "a response.completed event",
      response: (item: object) =>
        new Response(
          `data: ${JSON.stringify({
            response: { output: [item] },
            type: "response.completed",
          })}\n\n`,
          { headers: { "content-type": "text/event-stream" }, status: 200 },
        ),
    },
  ])(
    "rejects a non-message output_text with non-text content from $label before returning its valid local tool call",
    async ({ response }) => {
      const providerPayload = "Fournisseur: partie output_text non textuelle.";
      const functionCall = {
        arguments: '{"markdown":"# Brouillon"}',
        call_id: "call-with-malformed-non-message-output-text",
        content: [{ text: { providerPayload }, type: "output_text" }],
        name: "create_note",
        type: "function_call",
      };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(functionCall)));

      const error = await completeCodexAgent({
        instructions: "Utilise un outil local.",
        messages: [{ content: "Crée une note.", role: "user" }],
        model: "gpt-5.6-luna",
        token,
        toolChoice: "required",
      }).catch((reason: unknown) => reason);

      expect(error).toMatchObject({
        message: "L’assistant n’a pas pu répondre.",
      });
      expect(String(error)).not.toContain(providerPayload);
      expect(
        JSON.stringify(error, Object.getOwnPropertyNames(error as Error)),
      ).not.toContain(providerPayload);
    },
  );

  it("rejects a non-assistant Responses message without content before a valid local tool call in every flow without exposing its fixture", async () => {
    const providerFixture = "provider-non-assistant-message-without-content";
    const message = { role: "user", type: "message" };
    const functionCall = {
      arguments: JSON.stringify({ value: providerFixture }),
      call_id: "call-after-non-assistant-message-without-content",
      name: "create_note",
      type: "function_call",
    };
    const responses = [
      new Response(JSON.stringify({ output: [message, functionCall] }), {
        headers: { "content-type": "application/json" },
        status: 200,
      }),
      new Response(
        [
          { item: message, type: "response.output_item.done" },
          { ...functionCall, type: "response.function_call_arguments.done" },
        ]
          .map((event) => `data: ${JSON.stringify(event)}`)
          .join("\n\n"),
        { headers: { "content-type": "text/event-stream" }, status: 200 },
      ),
      new Response(
        `data: ${JSON.stringify({
          response: { output: [message, functionCall] },
          type: "response.completed",
        })}\n\n`,
        { headers: { "content-type": "text/event-stream" }, status: 200 },
      ),
    ];

    for (const response of responses) {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
      let result: Awaited<ReturnType<typeof completeCodexAgent>> | undefined;
      const error = await completeCodexAgent({
        instructions: "Utilise un outil local.",
        messages: [{ content: "Crée une note.", role: "user" }],
        model: "gpt-5.6-luna",
        token,
        toolChoice: "required",
        tools: [
          {
            description: "Crée une note.",
            name: "create_note",
            parameters: { type: "object" },
          },
        ],
      })
        .then((agentResponse) => {
          result = agentResponse;
          return undefined;
        })
        .catch((reason: unknown) => reason);

      expect(result).toBeUndefined();
      expect(error).toMatchObject({
        message: "L’assistant n’a pas pu répondre.",
      });
      const serialized = JSON.stringify(
        error,
        Object.getOwnPropertyNames(error as Error),
      );
      expect(String(error)).not.toContain(providerFixture);
      expect(serialized).not.toContain(providerFixture);
    }
  });

  it("rejects completed SSE output items even when the event includes output_text", async () => {
    const validCall = {
      arguments: '{"markdown":"# Brouillon"}',
      call_id: "call-before-completed-output-text",
      name: "create_note",
      type: "response.function_call_arguments.done",
    };
    const completed = {
      output_text: "Réponse finale.",
      response: { output: [null] },
      type: "response.completed",
    };
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(
            [validCall, completed]
              .map((event) => `data: ${JSON.stringify(event)}`)
              .join("\n\n"),
            { headers: { "content-type": "text/event-stream" }, status: 200 },
          ),
        ),
    );

    await expect(
      completeCodexAgent({
        instructions: "Utilise un outil local.",
        messages: [{ content: "Crée une note.", role: "user" }],
        model: "gpt-5.6-luna",
        token,
        toolChoice: "required",
      }),
    ).rejects.toMatchObject({
      message: "L’assistant n’a pas pu répondre.",
    });
  });

  it("rejects completed SSE event text alongside a nested local tool call without exposing provider text", async () => {
    const providerText = "# Markdown fournisseur à ne jamais afficher.";
    const completed = {
      output_text: providerText,
      response: {
        output: [
          {
            arguments: '{"markdown":"# Brouillon"}',
            call_id: "call-completed-output-text-and-tool",
            name: "create_note",
            type: "function_call",
          },
        ],
      },
      type: "response.completed",
    };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(`data: ${JSON.stringify(completed)}\n\n`, {
          headers: { "content-type": "text/event-stream" },
          status: 200,
        }),
      ),
    );

    const completion = completeCodexAgent({
      instructions: "Utilise un outil local.",
      messages: [{ content: "Crée une note.", role: "user" }],
      model: "gpt-5.6-luna",
      token,
      toolChoice: "required",
    });

    await expect(completion).rejects.toThrow(
      "L’assistant n’a pas pu répondre.",
    );
    await completion.catch((error: unknown) => {
      expect(JSON.stringify(error)).not.toContain(providerText);
      expect(String(error)).not.toContain(providerText);
    });
  });

  it.each([
    { label: "null", response: null },
    { label: "string", response: "not-a-response-object" },
    { label: "number", response: 42 },
    { label: "boolean", response: false },
    { label: "array", response: [] },
  ])(
    "rejects a completed SSE $label response envelope before returning a valid local tool call",
    async ({ response }) => {
      const validCall = {
        arguments: '{"markdown":"# Brouillon"}',
        call_id: "call-before-malformed-completed-response",
        name: "create_note",
        type: "response.function_call_arguments.done",
      };
      const completed = {
        output_text: "Réponse finale.",
        response,
        type: "response.completed",
      };
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockResolvedValue(
            new Response(
              [validCall, completed]
                .map((event) => `data: ${JSON.stringify(event)}`)
                .join("\n\n"),
              { headers: { "content-type": "text/event-stream" }, status: 200 },
            ),
          ),
      );

      await expect(
        completeCodexAgent({
          instructions: "Utilise un outil local.",
          messages: [{ content: "Crée une note.", role: "user" }],
          model: "gpt-5.6-luna",
          token,
          toolChoice: "required",
        }),
      ).rejects.toMatchObject({
        message: "L’assistant n’a pas pu répondre.",
      });
    },
  );

  it.each([
    { content: {}, label: "object" },
    { content: "not-an-output-content-array", label: "string" },
    { content: null, label: "null" },
    { content: [null], label: "array containing null" },
    {
      content: ["not-an-output-content-item"],
      label: "array containing string",
    },
    { content: [[]], label: "array containing array" },
  ])(
    "rejects a JSON or completed SSE message with $label content before returning a local tool call",
    async ({ content }) => {
      const functionCall = {
        arguments: '{"markdown":"# Brouillon"}',
        call_id: "call-after-malformed-message-content",
        name: "create_note",
        type: "function_call",
      };
      const output = [{ content, type: "message" }, functionCall];
      const responses = [
        new Response(JSON.stringify({ output }), {
          headers: { "content-type": "application/json" },
          status: 200,
        }),
        new Response(
          `data: ${JSON.stringify({
            response: { output },
            type: "response.completed",
          })}\n\n`,
          { headers: { "content-type": "text/event-stream" }, status: 200 },
        ),
      ];

      for (const response of responses) {
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));

        await expect(
          completeCodexAgent({
            instructions: "Utilise un outil local.",
            messages: [{ content: "Crée une note.", role: "user" }],
            model: "gpt-5.6-luna",
            token,
            toolChoice: "required",
          }),
        ).rejects.toMatchObject({
          message: "L’assistant n’a pas pu répondre.",
        });
      }
    },
  );

  it("reads a local tool call from a streamed ChatGPT subscription response", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(
            [
              "event: response.function_call_arguments.done",
              'data: {"type":"response.function_call_arguments.done","call_id":"call-stream-1","name":"create_note","arguments":"{\\\"markdown\\\":\\\"# Brouillon\\\"}"}',
              "",
              "event: response.completed",
              'data: {"type":"response.completed"}',
              "",
            ].join("\n"),
            { headers: { "content-type": "text/event-stream" }, status: 200 },
          ),
        ),
    );

    await expect(
      completeCodexAgent({
        instructions: "Utilise un outil local.",
        messages: [{ content: "Crée une note.", role: "user" }],
        model: "gpt-5.6-luna",
        token,
        toolChoice: "required",
        tools: [
          {
            description: "Crée une note.",
            name: "create_note",
            parameters: {
              additionalProperties: false,
              properties: { markdown: { type: "string" } },
              required: ["markdown"],
              type: "object",
            },
          },
        ],
        transport: "chatgpt",
      }),
    ).resolves.toEqual({
      functionCalls: [
        {
          arguments: '{"markdown":"# Brouillon"}',
          callId: "call-stream-1",
          name: "create_note",
        },
      ],
      text: "",
    });
  });

  it("rejects an unoffered streamed Responses tool before returning a later offered action without exposing its fixture", async () => {
    const providerFixture = "provider-unoffered-tool-fixture";
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          [
            {
              arguments: '{"markdown":"# À ne pas exécuter"}',
              call_id: "call-unoffered",
              name: providerFixture,
              type: "response.function_call_arguments.done",
            },
            {
              arguments: '{"markdown":"# Action connue"}',
              call_id: "call-offered-after-unoffered",
              name: "create_note",
              type: "response.function_call_arguments.done",
            },
          ]
            .map((event) => `data: ${JSON.stringify(event)}`)
            .join("\n\n"),
          { headers: { "content-type": "text/event-stream" }, status: 200 },
        ),
      ),
    );

    let result: Awaited<ReturnType<typeof completeCodexAgent>> | undefined;
    const error = await completeCodexAgent({
      instructions: "Utilise un outil local.",
      messages: [{ content: "Crée une note.", role: "user" }],
      model: "gpt-5.6-luna",
      token,
      toolChoice: "required",
      tools: [
        {
          description: "Crée une note.",
          name: "create_note",
          parameters: { type: "object" },
        },
      ],
      transport: "chatgpt",
    })
      .then((response) => {
        result = response;
        return undefined;
      })
      .catch((reason: unknown) => reason);

    expect(result).toBeUndefined();
    expect(error).toMatchObject({
      message: "L’assistant n’a pas pu répondre.",
    });
    const serialized = JSON.stringify(
      error,
      Object.getOwnPropertyNames(error as Error),
    );
    expect(String(error)).not.toContain(providerFixture);
    expect(serialized).not.toContain(providerFixture);
  });

  it("reads a completed tool item when the official arguments.done event has no call id or name", async () => {
    const functionCall = {
      arguments: '{"markdown":"# Brouillon"}',
      call_id: "call-stream-official-1",
      id: "fc-stream-official-1",
      name: "create_note",
      type: "function_call",
    };
    const events = [
      {
        arguments: functionCall.arguments,
        item_id: functionCall.id,
        output_index: 0,
        type: "response.function_call_arguments.done",
      },
      {
        item: functionCall,
        output_index: 0,
        type: "response.output_item.done",
      },
      { response: { output: [functionCall] }, type: "response.completed" },
    ];
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(
            events
              .map((event) => `data: ${JSON.stringify(event)}`)
              .join("\n\n"),
            { headers: { "content-type": "text/event-stream" }, status: 200 },
          ),
        ),
    );

    await expect(
      completeCodexAgent({
        instructions: "Utilise un outil local.",
        messages: [{ content: "Crée une note.", role: "user" }],
        model: "gpt-5.6-luna",
        token,
        transport: "chatgpt",
      }),
    ).resolves.toEqual({
      functionCalls: [
        {
          arguments: functionCall.arguments,
          callId: functionCall.call_id,
          name: functionCall.name,
        },
      ],
      text: "",
    });
  });

  it.each([
    {
      finalEvent: (functionCall: Record<string, unknown>) => ({
        item: functionCall,
        output_index: 0,
        type: "response.output_item.done",
      }),
      label: "response.output_item.done",
    },
    {
      finalEvent: (functionCall: Record<string, unknown>) => ({
        response: { output: [functionCall] },
        type: "response.completed",
      }),
      label: "response.completed",
    },
  ])(
    "accepts an official partial function-call reference only when $label resolves it exactly",
    async ({ finalEvent }) => {
      const functionCall = {
        arguments: '{"markdown":"# Brouillon officiel"}',
        call_id: "call-official-correlated",
        id: "fc-official-correlated",
        name: "create_note",
        type: "function_call",
      };
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response(
            [
              {
                arguments: functionCall.arguments,
                item_id: functionCall.id,
                output_index: 0,
                type: "response.function_call_arguments.done",
              },
              finalEvent(functionCall),
            ]
              .map((event) => `data: ${JSON.stringify(event)}`)
              .join("\n\n"),
            { headers: { "content-type": "text/event-stream" }, status: 200 },
          ),
        ),
      );

      await expect(
        completeCodexAgent({
          instructions: "Utilise un outil local.",
          messages: [{ content: "Crée une note.", role: "user" }],
          model: "gpt-5.6-luna",
          token,
          toolChoice: "required",
        }),
      ).resolves.toEqual({
        functionCalls: [
          {
            arguments: functionCall.arguments,
            callId: functionCall.call_id,
            name: functionCall.name,
          },
        ],
        text: "",
      });
    },
  );

  it.each([
    {
      finalEvent: (functionCall: Record<string, unknown>) => ({
        item: { ...functionCall, id: "fc-official-other" },
        output_index: 0,
        type: "response.output_item.done",
      }),
      label: "item_id divergent",
    },
    {
      finalEvent: (functionCall: Record<string, unknown>) => ({
        item: functionCall,
        output_index: 1,
        type: "response.output_item.done",
      }),
      label: "output_index divergent",
    },
    {
      finalEvent: (functionCall: Record<string, unknown>) => ({
        item: {
          ...functionCall,
          arguments: '{"markdown":"# Final différent"}',
        },
        output_index: 0,
        type: "response.output_item.done",
      }),
      label: "arguments divergents",
    },
    {
      finalEvent: () => undefined,
      label: "référence partielle non résolue",
    },
  ])(
    "rejects an official partial function-call reference with $label without exposing its fixture",
    async ({ finalEvent }) => {
      const providerFixture =
        "fixture-fournisseur-officielle-a-ne-pas-divulguer";
      const functionCall = {
        arguments: JSON.stringify({ markdown: providerFixture }),
        call_id: "call-official-mismatch",
        id: "fc-official-mismatch",
        name: "create_note",
        type: "function_call",
      };
      const final = finalEvent(functionCall);
      const events = [
        {
          arguments: functionCall.arguments,
          item_id: functionCall.id,
          output_index: 0,
          type: "response.function_call_arguments.done",
        },
        ...(final ? [final] : []),
      ];
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockResolvedValue(
            new Response(
              events
                .map((event) => `data: ${JSON.stringify(event)}`)
                .join("\n\n"),
              { headers: { "content-type": "text/event-stream" }, status: 200 },
            ),
          ),
      );

      const error = await completeCodexAgent({
        instructions: "Utilise un outil local.",
        messages: [{ content: "Crée une note.", role: "user" }],
        model: "gpt-5.6-luna",
        token,
        toolChoice: "required",
      }).catch((reason: unknown) => reason);

      expect(error).toMatchObject({
        message: "L’assistant n’a pas pu répondre.",
      });
      const serialized = JSON.stringify(
        error,
        Object.getOwnPropertyNames(error as Error),
      );
      expect(String(error)).not.toContain(providerFixture);
      expect(serialized).not.toContain(providerFixture);
    },
  );

  it("reads a local tool call from CRLF-framed ChatGPT subscription events", async () => {
    const functionCall = {
      arguments: '{"markdown":"# Brouillon CRLF"}',
      call_id: "call-stream-crlf-1",
      name: "create_note",
      type: "response.function_call_arguments.done",
    };
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(
            [functionCall, { type: "response.completed" }]
              .map((event) => `data: ${JSON.stringify(event)}`)
              .join("\r\n\r\n"),
            { headers: { "content-type": "text/event-stream" }, status: 200 },
          ),
        ),
    );

    await expect(
      completeCodexAgent({
        instructions: "Utilise un outil local.",
        messages: [{ content: "Crée une note.", role: "user" }],
        model: "gpt-5.6-luna",
        token,
        toolChoice: "required",
        transport: "chatgpt",
      }),
    ).resolves.toEqual({
      functionCalls: [
        {
          arguments: '{"markdown":"# Brouillon CRLF"}',
          callId: "call-stream-crlf-1",
          name: "create_note",
        },
      ],
      text: "",
    });
  });

  it("reads a local tool call from CR-only-framed ChatGPT subscription events", async () => {
    const functionCall = {
      arguments: '{"markdown":"# Brouillon CR"}',
      call_id: "call-stream-cr-1",
      name: "create_note",
      type: "response.function_call_arguments.done",
    };
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(
            [functionCall, { type: "response.completed" }]
              .map(
                (event) =>
                  `event: ${event.type}\rdata: ${JSON.stringify(event)}`,
              )
              .join("\r\r"),
            { headers: { "content-type": "text/event-stream" }, status: 200 },
          ),
        ),
    );

    await expect(
      completeCodexAgent({
        instructions: "Utilise un outil local.",
        messages: [{ content: "Crée une note.", role: "user" }],
        model: "gpt-5.6-luna",
        token,
        toolChoice: "required",
        transport: "chatgpt",
      }),
    ).resolves.toEqual({
      functionCalls: [
        {
          arguments: '{"markdown":"# Brouillon CR"}',
          callId: "call-stream-cr-1",
          name: "create_note",
        },
      ],
      text: "",
    });
  });

  it.each([
    { contentType: "text/event-stream", label: "an SSE content type" },
    { contentType: "application/json", label: "an SSE body" },
  ])(
    "rejects an invalid SSE frame before a valid local tool call detected from $label",
    async ({ contentType }) => {
      const validCall = {
        arguments: '{"markdown":"# Brouillon"}',
        call_id: "call-valid-after-malformed-frame",
        name: "create_note",
        type: "response.function_call_arguments.done",
      };
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockResolvedValue(
            new Response(
              ["data: not-json", `data: ${JSON.stringify(validCall)}`].join(
                "\n\n",
              ),
              { headers: { "content-type": contentType }, status: 200 },
            ),
          ),
      );

      await expect(
        completeCodexAgent({
          instructions: "Utilise un outil local.",
          messages: [{ content: "Crée une note.", role: "user" }],
          model: "gpt-5.6-luna",
          token,
          toolChoice: "required",
        }),
      ).rejects.toThrow("L’assistant n’a pas pu répondre.");
    },
  );

  it.each([
    { label: "null", payload: null },
    { label: "an array", payload: [] },
    { label: "a string", payload: "not an event object" },
  ])(
    "rejects structurally invalid SSE JSON $label before a valid local tool call",
    async ({ payload }) => {
      const validCall = {
        arguments: '{"markdown":"# Brouillon"}',
        call_id: "call-valid-after-invalid-json-structure",
        name: "create_note",
        type: "response.function_call_arguments.done",
      };
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockResolvedValue(
            new Response(
              [
                `data: ${JSON.stringify(payload)}`,
                `data: ${JSON.stringify(validCall)}`,
              ].join("\n\n"),
              { headers: { "content-type": "text/event-stream" }, status: 200 },
            ),
          ),
      );

      await expect(
        completeCodexAgent({
          instructions: "Utilise un outil local.",
          messages: [{ content: "Crée une note.", role: "user" }],
          model: "gpt-5.6-luna",
          token,
          toolChoice: "required",
        }),
      ).rejects.toThrow("L’assistant n’a pas pu répondre.");
    },
  );

  it.each([
    { label: "absent" },
    { item: null, label: "null" },
    { item: "not-an-output-item", label: "string" },
    { item: 42, label: "number" },
    { item: [], label: "array" },
  ])(
    "rejects a $label output item before a valid local tool call",
    async ({ item }) => {
      const malformedEvent: Record<string, unknown> = {
        type: "response.output_item.done",
      };
      if (item !== undefined) {
        malformedEvent.item = item;
      }
      const validCall = {
        arguments: '{"markdown":"# Brouillon"}',
        call_id: "call-valid-after-malformed-output-item",
        name: "create_note",
        type: "response.function_call_arguments.done",
      };
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockResolvedValue(
            new Response(
              [malformedEvent, validCall]
                .map((event) => `data: ${JSON.stringify(event)}`)
                .join("\n\n"),
              { headers: { "content-type": "text/event-stream" }, status: 200 },
            ),
          ),
      );

      await expect(
        completeCodexAgent({
          instructions: "Utilise un outil local.",
          messages: [{ content: "Crée une note.", role: "user" }],
          model: "gpt-5.6-luna",
          token,
          toolChoice: "required",
        }),
      ).rejects.toMatchObject({
        message: "L’assistant n’a pas pu répondre.",
      });
    },
  );

  it("rejects a message output item before a valid local tool call", async () => {
    const messageItem = {
      content: [{ text: "Je prépare la note.", type: "output_text" }],
      role: "assistant",
      type: "message",
    };
    const validCall = {
      arguments: '{"markdown":"# Brouillon"}',
      call_id: "call-after-message-output-item",
      name: "create_note",
      type: "response.function_call_arguments.done",
    };
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(
            [
              { item: messageItem, type: "response.output_item.done" },
              validCall,
            ]
              .map((event) => `data: ${JSON.stringify(event)}`)
              .join("\n\n"),
            { headers: { "content-type": "text/event-stream" }, status: 200 },
          ),
        ),
    );

    await expect(
      completeCodexAgent({
        instructions: "Utilise un outil local.",
        messages: [{ content: "Crée une note.", role: "user" }],
        model: "gpt-5.6-luna",
        token,
        toolChoice: "required",
      }),
    ).rejects.toMatchObject({
      message: "L’assistant n’a pas pu répondre.",
    });
  });

  it.each([
    {
      label: "a JSON Responses body",
      response: (messageItem: object, _validCall: object) =>
        new Response(JSON.stringify({ output: [messageItem] }), {
          headers: { "content-type": "application/json" },
          status: 200,
        }),
    },
    {
      label: "a response.output_item.done event before a valid local tool call",
      response: (messageItem: object, validCall: object) =>
        new Response(
          [{ item: messageItem, type: "response.output_item.done" }, validCall]
            .map((event) => `data: ${JSON.stringify(event)}`)
            .join("\n\n"),
          { headers: { "content-type": "text/event-stream" }, status: 200 },
        ),
    },
    {
      label: "a response.completed event",
      response: (messageItem: object, _validCall: object) =>
        new Response(
          `data: ${JSON.stringify({
            response: { output: [messageItem] },
            type: "response.completed",
          })}\n\n`,
          { headers: { "content-type": "text/event-stream" }, status: 200 },
        ),
    },
  ])(
    "rejects a non-assistant Responses message with content from $label without exposing its text",
    async ({ response }) => {
      const providerText = "Fournisseur: message utilisateur inattendu.";
      const messageItem = {
        content: [{ text: providerText, type: "output_text" }],
        role: "user",
        type: "message",
      };
      const validCall = {
        arguments: '{"markdown":"# Brouillon"}',
        call_id: "call-after-non-assistant-message",
        name: "create_note",
        type: "response.function_call_arguments.done",
      };
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(response(messageItem, validCall)),
      );

      const error = await completeCodexAgent({
        instructions: "Utilise un outil local.",
        messages: [{ content: "Crée une note.", role: "user" }],
        model: "gpt-5.6-luna",
        token,
        toolChoice: "required",
      }).catch((reason: unknown) => reason);

      expect(error).toMatchObject({
        message: "L’assistant n’a pas pu répondre.",
      });
      const serialized = JSON.stringify(
        error,
        Object.getOwnPropertyNames(error as Error),
      );
      expect(String(error)).not.toContain(providerText);
      expect(serialized).not.toContain(providerText);
    },
  );

  it.each([
    {
      label: "a JSON Responses body",
      response: new Response(
        JSON.stringify({
          output: [
            {
              content: [{ text: "fixture-safe", type: "output_text" }],
              type: "reasoning",
            },
          ],
        }),
        { headers: { "content-type": "application/json" }, status: 200 },
      ),
    },
    {
      label: "a response.output_item.done event before a valid local tool call",
      response: new Response(
        [
          {
            item: {
              content: [{ text: "fixture-safe", type: "output_text" }],
              type: "reasoning",
            },
            type: "response.output_item.done",
          },
          {
            arguments: '{"operation":"create"}',
            call_id: "call-after-reasoning-content",
            name: "create_note",
            type: "response.function_call_arguments.done",
          },
        ]
          .map((event) => `data: ${JSON.stringify(event)}`)
          .join("\n\n"),
        { headers: { "content-type": "text/event-stream" }, status: 200 },
      ),
    },
  ])(
    "rejects Responses content on a non-message item from $label without returning a local action",
    async ({ response }) => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));

      let result: Awaited<ReturnType<typeof completeCodexAgent>> | undefined;
      const error = await completeCodexAgent({
        instructions: "Utilise un outil local.",
        messages: [{ content: "Crée une note.", role: "user" }],
        model: "gpt-5.6-luna",
        token,
        toolChoice: "required",
      })
        .then((response) => {
          result = response;
          return undefined;
        })
        .catch((reason: unknown) => reason);

      expect(result).toBeUndefined();
      expect(error).toMatchObject({
        message: "L’assistant n’a pas pu répondre.",
      });
      const serialized = JSON.stringify(
        error,
        Object.getOwnPropertyNames(error as Error),
      );
      expect(String(error)).not.toContain("fixture-safe");
      expect(serialized).not.toContain("fixture-safe");
    },
  );

  it("rejects a non-assistant added SSE message before returning a local tool call without exposing its text", async () => {
    const providerText = "Fournisseur: message ajouté inattendu.";
    const addedMessage = {
      content: [{ text: providerText, type: "output_text" }],
      role: "user",
      type: "message",
    };
    const validCall = {
      arguments: '{"operation":"create"}',
      call_id: "call-after-non-assistant-added-message",
      name: "create_note",
      type: "response.function_call_arguments.done",
    };
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(
            [
              { item: addedMessage, type: "response.output_item.added" },
              validCall,
            ]
              .map((event) => `data: ${JSON.stringify(event)}`)
              .join("\n\n"),
            { headers: { "content-type": "text/event-stream" }, status: 200 },
          ),
        ),
    );

    let response: Awaited<ReturnType<typeof completeCodexAgent>> | undefined;
    const error = await completeCodexAgent({
      instructions: "Utilise un outil local.",
      messages: [{ content: "Crée une note.", role: "user" }],
      model: "gpt-5.6-luna",
      token,
      toolChoice: "required",
    })
      .then((result) => {
        response = result;
        return undefined;
      })
      .catch((reason: unknown) => reason);

    expect(error).toMatchObject({
      message: "L’assistant n’a pas pu répondre.",
    });
    const serialized = JSON.stringify(
      error,
      Object.getOwnPropertyNames(error as Error),
    );
    expect(response).toBeUndefined();
    expect(String(error)).not.toContain(providerText);
    expect(serialized).not.toContain(providerText);
  });

  it("accepts the in-progress function call announcement of a real ChatGPT stream", async () => {
    const item = {
      call_id: "call_187d",
      id: "fc_05df",
      name: "create_note",
      type: "function_call",
    };
    const args = '{"markdown":"# Courses\\n\\n- Pain"}';
    const events = [
      {
        response: { id: "resp_1", status: "in_progress" },
        type: "response.created",
      },
      {
        item: { ...item, arguments: "", status: "in_progress" },
        output_index: 0,
        type: "response.output_item.added",
      },
      {
        delta: '{"markdown":',
        item_id: item.id,
        output_index: 0,
        type: "response.function_call_arguments.delta",
      },
      {
        arguments: args,
        item_id: item.id,
        output_index: 0,
        type: "response.function_call_arguments.done",
      },
      {
        item: { ...item, arguments: args, status: "completed" },
        output_index: 0,
        type: "response.output_item.done",
      },
      {
        response: {
          output: [{ ...item, arguments: args, status: "completed" }],
          status: "completed",
        },
        type: "response.completed",
      },
    ];
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(
            events
              .map(
                (event) =>
                  `event: ${event.type}\ndata: ${JSON.stringify(event)}`,
              )
              .join("\n\n"),
            { headers: { "content-type": "text/event-stream" }, status: 200 },
          ),
        ),
    );

    await expect(
      completeCodexAgent({
        instructions: "Utilise un outil local.",
        messages: [{ content: "Crée une note.", role: "user" }],
        model: "gpt-6-luna",
        token,
        toolChoice: "auto",
        tools: [
          {
            description: "Crée une note.",
            name: "create_note",
            parameters: {
              additionalProperties: false,
              properties: { markdown: { type: "string" } },
              required: ["markdown"],
              type: "object",
            },
          },
        ],
        transport: "chatgpt",
      }),
    ).resolves.toEqual({
      functionCalls: [
        { arguments: args, callId: "call_187d", name: "create_note" },
      ],
      text: "",
    });
  });

  it.each([
    { label: "without a call id", patch: { call_id: undefined } },
    { label: "with a blank call id", patch: { call_id: " " } },
    { label: "without a name", patch: { name: "" } },
  ])(
    "rejects an announced function call $label even when the stream later completes it",
    async ({ patch }) => {
      const item = {
        call_id: "call_1",
        id: "fc_1",
        name: "create_note",
        type: "function_call",
      };
      const args = '{"markdown":"# Note"}';
      const events = [
        {
          item: { ...item, arguments: "", status: "in_progress", ...patch },
          output_index: 0,
          type: "response.output_item.added",
        },
        {
          arguments: args,
          item_id: item.id,
          output_index: 0,
          type: "response.function_call_arguments.done",
        },
        {
          item: { ...item, arguments: args, status: "completed" },
          output_index: 0,
          type: "response.output_item.done",
        },
        {
          response: {
            output: [{ ...item, arguments: args, status: "completed" }],
            status: "completed",
          },
          type: "response.completed",
        },
      ];
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockResolvedValue(
            new Response(
              events
                .map((event) => `data: ${JSON.stringify(event)}`)
                .join("\n\n"),
              { headers: { "content-type": "text/event-stream" }, status: 200 },
            ),
          ),
      );
      let response: Awaited<ReturnType<typeof completeCodexAgent>> | undefined;
      const error = await completeCodexAgent({
        instructions: "x",
        messages: [{ content: "Crée une note.", role: "user" }],
        model: "gpt-6-luna",
        token,
        tools: [
          {
            description: "Crée une note.",
            name: "create_note",
            parameters: {
              additionalProperties: false,
              properties: { markdown: { type: "string" } },
              required: ["markdown"],
              type: "object",
            },
          },
        ],
        transport: "chatgpt",
      })
        .then((result) => {
          response = result;
          return undefined;
        })
        .catch((reason: unknown) => reason);

      expect(response).toBeUndefined();
      expect(error).toMatchObject({
        message: "L’assistant n’a pas pu répondre.",
      });
    },
  );

  it("rejects a malformed added SSE function call before returning a local tool call without exposing its fixture", async () => {
    const providerFixture = "fixture-added-function-call";
    const malformedFunctionCall = {
      arguments: providerFixture,
      name: "fixture_action",
      type: "function_call",
    };
    const validCall = {
      arguments: '{"operation":"create"}',
      call_id: "call-after-malformed-added-function",
      name: "create_note",
      type: "response.function_call_arguments.done",
    };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          [
            {
              item: malformedFunctionCall,
              type: "response.output_item.added",
            },
            validCall,
          ]
            .map((event) => `data: ${JSON.stringify(event)}`)
            .join("\n\n"),
          { headers: { "content-type": "text/event-stream" }, status: 200 },
        ),
      ),
    );

    let response: Awaited<ReturnType<typeof completeCodexAgent>> | undefined;
    const error = await completeCodexAgent({
      instructions: "Utilise un outil local.",
      messages: [{ content: "Crée une note.", role: "user" }],
      model: "gpt-5.6-luna",
      token,
      toolChoice: "required",
    })
      .then((result) => {
        response = result;
        return undefined;
      })
      .catch((reason: unknown) => reason);

    expect(error).toMatchObject({
      message: "L’assistant n’a pas pu répondre.",
    });
    const serialized = JSON.stringify(
      error,
      Object.getOwnPropertyNames(error as Error),
    );
    expect(response).toBeUndefined();
    expect(String(error)).not.toContain(providerFixture);
    expect(serialized).not.toContain(providerFixture);
  });

  it.each([
    { content: {}, label: "object" },
    { content: "not-an-output-content-array", label: "string" },
    { content: null, label: "null" },
    { content: [null], label: "array containing null" },
    {
      content: ["not-an-output-content-item"],
      label: "array containing string",
    },
    { content: [[]], label: "array containing array" },
  ])(
    "rejects a streamed message output item with $label content before returning a local tool call",
    async ({ content }) => {
      const malformedEvent = {
        item: { content, type: "message" },
        type: "response.output_item.done",
      };
      const validCall = {
        arguments: '{"markdown":"# Brouillon"}',
        call_id: "call-after-malformed-streamed-message-content",
        name: "create_note",
        type: "response.function_call_arguments.done",
      };
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockResolvedValue(
            new Response(
              [malformedEvent, validCall]
                .map((event) => `data: ${JSON.stringify(event)}`)
                .join("\n\n"),
              { headers: { "content-type": "text/event-stream" }, status: 200 },
            ),
          ),
      );

      await expect(
        completeCodexAgent({
          instructions: "Utilise un outil local.",
          messages: [{ content: "Crée une note.", role: "user" }],
          model: "gpt-5.6-luna",
          token,
          toolChoice: "required",
        }),
      ).rejects.toMatchObject({
        message: "L’assistant n’a pas pu répondre.",
      });
    },
  );

  it.each([
    { label: "null", text: null },
    { label: "number", text: 42 },
    { label: "boolean", text: true },
    { label: "object", text: { providerMarkdown: "# Markdown fournisseur" } },
    { label: "array", text: ["# Markdown fournisseur"] },
  ])(
    "rejects a $label output_text part from every Responses flow before returning a local tool call",
    async ({ text }) => {
      const malformedMessage = {
        content: [{ text, type: "output_text" }],
        type: "message",
      };
      const validCall = {
        arguments: '{"markdown":"# Brouillon"}',
        call_id: "call-after-malformed-output-text-part",
        name: "create_note",
        type: "function_call",
      };
      const responses = [
        () =>
          new Response(
            JSON.stringify({ output: [malformedMessage, validCall] }),
            {
              headers: { "content-type": "application/json" },
              status: 200,
            },
          ),
        () =>
          new Response(
            [
              { item: malformedMessage, type: "response.output_item.done" },
              { ...validCall, type: "response.function_call_arguments.done" },
            ]
              .map((event) => `data: ${JSON.stringify(event)}`)
              .join("\n\n"),
            { headers: { "content-type": "text/event-stream" }, status: 200 },
          ),
        () =>
          new Response(
            `data: ${JSON.stringify({
              response: { output: [malformedMessage, validCall] },
              type: "response.completed",
            })}\n\n`,
            { headers: { "content-type": "text/event-stream" }, status: 200 },
          ),
      ];

      for (const response of responses) {
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response()));

        try {
          await completeCodexAgent({
            instructions: "Utilise un outil local.",
            messages: [{ content: "Crée une note.", role: "user" }],
            model: "gpt-5.6-luna",
            token,
            toolChoice: "required",
          });
          throw new Error(
            "Expected malformed output_text part to be rejected.",
          );
        } catch (error) {
          const serialized = JSON.stringify(
            error,
            Object.getOwnPropertyNames(error),
          );
          expect(error).toMatchObject({
            message: "L’assistant n’a pas pu répondre.",
          });
          expect(String(error)).toBe("Error: L’assistant n’a pas pu répondre.");
          expect(serialized).not.toContain("Markdown fournisseur");
        }
      }
    },
  );

  it.each(["", "   "])(
    "rejects blank function call arguments from every Responses API flow",
    async (argumentsValue) => {
      const functionCall = {
        arguments: argumentsValue,
        call_id: "call-blank-response",
        name: "create_note",
        type: "function_call",
      };
      const responses = [
        new Response(JSON.stringify({ output: [functionCall] }), {
          headers: { "content-type": "application/json" },
          status: 200,
        }),
        new Response(
          `data: ${JSON.stringify({
            ...functionCall,
            type: "response.function_call_arguments.done",
          })}\n\n`,
          { headers: { "content-type": "text/event-stream" }, status: 200 },
        ),
        new Response(
          `data: ${JSON.stringify({
            item: functionCall,
            type: "response.output_item.done",
          })}\n\n`,
          { headers: { "content-type": "text/event-stream" }, status: 200 },
        ),
        new Response(
          `data: ${JSON.stringify({
            response: { output: [functionCall] },
            type: "response.completed",
          })}\n\n`,
          { headers: { "content-type": "text/event-stream" }, status: 200 },
        ),
      ];

      for (const response of responses) {
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));

        await expect(
          completeCodexAgent({
            instructions: "Utilise un outil local.",
            messages: [{ content: "Crée une note.", role: "user" }],
            model: "gpt-5.6-luna",
            token,
            toolChoice: "required",
          }),
        ).rejects.toThrow("L’assistant n’a pas pu répondre.");
      }
    },
  );

  it.each([
    { label: "non-JSON", value: "invalid-arguments" },
    { label: "a JSON string", value: '"invalid-arguments"' },
    { label: "a JSON array", value: "[]" },
    { label: "JSON null", value: "null" },
    { label: "a JSON number", value: "42" },
  ])(
    "rejects $label function call arguments from JSON, direct SSE, and official SSE Responses flows before returning a local action",
    async ({ value }) => {
      const functionCall = {
        arguments: value,
        call_id: "call-invalid-object-arguments",
        id: "fc-invalid-object-arguments",
        name: "create_note",
        type: "function_call",
      };
      const responses = [
        new Response(JSON.stringify({ output: [functionCall] }), {
          headers: { "content-type": "application/json" },
          status: 200,
        }),
        new Response(
          `data: ${JSON.stringify({
            ...functionCall,
            type: "response.function_call_arguments.done",
          })}\n\n`,
          { headers: { "content-type": "text/event-stream" }, status: 200 },
        ),
        new Response(
          [
            {
              arguments: functionCall.arguments,
              item_id: functionCall.id,
              output_index: 0,
              type: "response.function_call_arguments.done",
            },
            {
              item: functionCall,
              output_index: 0,
              type: "response.output_item.done",
            },
          ]
            .map((event) => `data: ${JSON.stringify(event)}`)
            .join("\n\n"),
          { headers: { "content-type": "text/event-stream" }, status: 200 },
        ),
      ];

      for (const response of responses) {
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));

        let result: Awaited<ReturnType<typeof completeCodexAgent>> | undefined;
        const error = await completeCodexAgent({
          instructions: "Utilise un outil local.",
          messages: [{ content: "Crée une note.", role: "user" }],
          model: "gpt-5.6-luna",
          token,
          toolChoice: "required",
          tools: [
            {
              description: "Crée une note.",
              name: "create_note",
              parameters: { type: "object" },
            },
          ],
        })
          .then((agentResponse) => {
            result = agentResponse;
            return undefined;
          })
          .catch((reason: unknown) => reason);

        expect(result).toBeUndefined();
        expect(error).toMatchObject({
          message: "L’assistant n’a pas pu répondre.",
        });
      }
    },
  );

  it.each([
    { label: "non-JSON", value: "invalid-arguments" },
    { label: "a JSON string", value: '"invalid-arguments"' },
    { label: "a JSON scalar", value: "42" },
    { label: "a JSON array", value: "[]" },
    { label: "JSON null", value: "null" },
  ])(
    "rejects an official partial $label argument before awaiting a final call or returning a local action",
    async ({ value }) => {
      const parse = vi.spyOn(JSON, "parse");
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response(
            `data: ${JSON.stringify({
              arguments: value,
              item_id: "fc-invalid-official-partial",
              output_index: 0,
              type: "response.function_call_arguments.done",
            })}\n\n`,
            { headers: { "content-type": "text/event-stream" }, status: 200 },
          ),
        ),
      );

      let result: Awaited<ReturnType<typeof completeCodexAgent>> | undefined;
      const error = await completeCodexAgent({
        instructions: "Utilise un outil local.",
        messages: [{ content: "Crée une note.", role: "user" }],
        model: "gpt-5.6-luna",
        token,
        toolChoice: "required",
      })
        .then((response) => {
          result = response;
          return undefined;
        })
        .catch((reason: unknown) => reason);

      expect(result).toBeUndefined();
      expect(error).toMatchObject({
        message: "L’assistant n’a pas pu répondre.",
      });
      expect(parse).toHaveBeenCalledWith(value);
    },
  );

  it.each(["", "   "])(
    "rejects blank Responses arguments even when another call is valid",
    async (argumentsValue) => {
      const blankFunctionCall = {
        arguments: argumentsValue,
        call_id: "call-blank-response",
        name: "create_note",
        type: "function_call",
      };
      const validFunctionCall = {
        arguments: '{"markdown":"# Brouillon"}',
        call_id: "call-valid-response",
        name: "create_note",
        type: "function_call",
      };
      const responses = [
        new Response(
          JSON.stringify({ output: [blankFunctionCall, validFunctionCall] }),
          { headers: { "content-type": "application/json" }, status: 200 },
        ),
        new Response(
          [blankFunctionCall, validFunctionCall]
            .map(
              (call) =>
                `data: ${JSON.stringify({
                  ...call,
                  type: "response.function_call_arguments.done",
                })}`,
            )
            .join("\n\n"),
          { headers: { "content-type": "text/event-stream" }, status: 200 },
        ),
      ];

      for (const response of responses) {
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));

        await expect(
          completeCodexAgent({
            instructions: "Utilise un outil local.",
            messages: [{ content: "Crée une note.", role: "user" }],
            model: "gpt-5.6-luna",
            token,
            toolChoice: "required",
          }),
        ).rejects.toThrow("L’assistant n’a pas pu répondre.");
      }
    },
  );

  it.each(["call_id", "name"] as const)(
    "rejects blank Responses %s identifiers from every flow",
    async (identifier) => {
      for (const identifierValue of ["", "   "]) {
        const malformedFunctionCall = {
          arguments: '{"markdown":"# Brouillon"}',
          call_id: "call-blank-identifier",
          name: "create_note",
          type: "function_call",
          [identifier]: identifierValue,
        };
        const validFunctionCall = {
          arguments: '{"markdown":"# Brouillon"}',
          call_id: "call-valid-identifier",
          name: "create_note",
          type: "function_call",
        };
        const responses = [
          new Response(
            JSON.stringify({
              output: [malformedFunctionCall, validFunctionCall],
            }),
            { headers: { "content-type": "application/json" }, status: 200 },
          ),
          new Response(
            [malformedFunctionCall, validFunctionCall]
              .map(
                (call) =>
                  `data: ${JSON.stringify({
                    ...call,
                    type: "response.function_call_arguments.done",
                  })}`,
              )
              .join("\n\n"),
            { headers: { "content-type": "text/event-stream" }, status: 200 },
          ),
          new Response(
            [malformedFunctionCall, validFunctionCall]
              .map(
                (item) =>
                  `data: ${JSON.stringify({
                    item,
                    type: "response.output_item.done",
                  })}`,
              )
              .join("\n\n"),
            { headers: { "content-type": "text/event-stream" }, status: 200 },
          ),
          new Response(
            JSON.stringify({
              response: {
                output: [malformedFunctionCall, validFunctionCall],
              },
              type: "response.completed",
            }),
            { headers: { "content-type": "text/event-stream" }, status: 200 },
          ),
        ];

        for (const response of responses) {
          vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));

          await expect(
            completeCodexAgent({
              instructions: "Utilise un outil local.",
              messages: [{ content: "Crée une note.", role: "user" }],
              model: "gpt-5.6-luna",
              token,
              toolChoice: "required",
            }),
          ).rejects.toThrow("L’assistant n’a pas pu répondre.");
        }
      }
    },
  );

  it.each(["call_id", "name", "arguments"] as const)(
    "rejects malformed Responses %s values from every flow",
    async (field) => {
      const malformedValues: Array<{ label: string; value?: unknown }> = [
        { label: "absent" },
        { label: "null", value: null },
        { label: "number", value: 42 },
        { label: "object", value: {} },
        { label: "empty", value: "" },
        { label: "blank", value: "   " },
      ];
      const validFunctionCall = {
        arguments: '{"markdown":"# Brouillon"}',
        call_id: "call-valid-response",
        name: "create_note",
        type: "function_call",
      };

      for (const { value } of malformedValues) {
        const malformedFunctionCall: Record<string, unknown> = {
          arguments: '{"markdown":"# Brouillon"}',
          call_id: "call-malformed-response",
          name: "create_note",
          type: "function_call",
        };
        if (value === undefined) {
          delete malformedFunctionCall[field];
        } else {
          malformedFunctionCall[field] = value;
        }
        const responses = [
          new Response(
            JSON.stringify({
              output: [malformedFunctionCall, validFunctionCall],
            }),
            { headers: { "content-type": "application/json" }, status: 200 },
          ),
          new Response(
            [malformedFunctionCall, validFunctionCall]
              .map(
                (call) =>
                  `data: ${JSON.stringify({
                    ...call,
                    type: "response.function_call_arguments.done",
                  })}`,
              )
              .join("\n\n"),
            { headers: { "content-type": "text/event-stream" }, status: 200 },
          ),
          new Response(
            [malformedFunctionCall, validFunctionCall]
              .map(
                (item) =>
                  `data: ${JSON.stringify({
                    item,
                    type: "response.output_item.done",
                  })}`,
              )
              .join("\n\n"),
            { headers: { "content-type": "text/event-stream" }, status: 200 },
          ),
          new Response(
            `data: ${JSON.stringify({
              response: {
                output: [malformedFunctionCall, validFunctionCall],
              },
              type: "response.completed",
            })}\n\n`,
            { headers: { "content-type": "text/event-stream" }, status: 200 },
          ),
        ];

        for (const response of responses) {
          vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));

          await expect(
            completeCodexAgent({
              instructions: "Utilise un outil local.",
              messages: [{ content: "Crée une note.", role: "user" }],
              model: "gpt-5.6-luna",
              token,
              toolChoice: "required",
            }),
          ).rejects.toMatchObject({
            message: "L’assistant n’a pas pu répondre.",
          });
        }
      }
    },
  );

  it("rejects conflicting streamed calls sharing a call id", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(
            [
              "event: response.function_call_arguments.done",
              'data: {"type":"response.function_call_arguments.done","call_id":"call-stream-2","name":"create_note","arguments":"{\\\"value\\\":\\\"first\\\"}"}',
              "",
              "event: response.function_call_arguments.done",
              'data: {"type":"response.function_call_arguments.done","call_id":"call-stream-2","name":"create_note","arguments":"{\\\"value\\\":\\\"second\\\"}"}',
              "",
              "event: response.completed",
              'data: {"type":"response.completed"}',
              "",
            ].join("\n"),
            { headers: { "content-type": "text/event-stream" }, status: 200 },
          ),
        ),
    );

    await expect(
      completeCodexAgent({
        instructions: "Utilise un outil local.",
        messages: [{ content: "Effectue une action.", role: "user" }],
        model: "gpt-5.6-luna",
        token,
        transport: "chatgpt",
      }),
    ).rejects.toThrow("L’assistant a fourni plusieurs actions.");
  });

  it("does not leak the token or note content in thrown errors", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: {
              message: `Invalid token ${token} for note # Secret diary`,
            },
          }),
          { status: 401 },
        ),
      ),
    );

    await expect(
      completeCodexChat({
        instructions: "x",
        messages: [{ content: "# Secret diary", role: "user" }],
        model: "gpt-5.6-sol",
        token,
      }),
    ).rejects.toThrow("Clé ou jeton refusé par le fournisseur.");

    try {
      await completeCodexChat({
        instructions: "x",
        messages: [{ content: "# Secret diary", role: "user" }],
        model: "gpt-5.6-sol",
        token,
      });
    } catch (error) {
      const serialized = JSON.stringify(
        error,
        Object.getOwnPropertyNames(error),
      );
      expect(serialized).not.toContain(token);
      expect(serialized).not.toContain("Secret diary");
    }
  });

  it("maps a network failure without echoing the credential", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new TypeError(`Failed to fetch ${token}`)),
    );

    await expect(
      completeCodexChat({
        instructions: "x",
        messages: [{ content: "hello", role: "user" }],
        model: "gpt-5.6-sol",
        token,
      }),
    ).rejects.toThrow("Impossible de joindre l’assistant.");
  });

  it("sends ChatGPT subscription requests as a Codex SSE stream", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          [
            "event: response.output_text.delta",
            'data: {"type":"response.output_text.delta","delta":"Brouillon "}',
            "",
            "event: response.output_text.delta",
            'data: {"type":"response.output_text.delta","delta":"abo."}',
            "",
            "event: response.completed",
            'data: {"type":"response.completed","response":{"output_text":"Brouillon abo."}}',
            "",
          ].join("\n"),
          {
            headers: { "content-type": "text/event-stream" },
            status: 200,
          },
        ),
      ),
    );

    await expect(
      completeCodexChat({
        accountId: "acct-42",
        instructions: "Rédige du Markdown.",
        messages: [{ content: "Écris.", role: "user" }],
        model: "gpt-5.6-luna",
        reasoningEffort: "high",
        serviceTier: "fast",
        token,
        transport: "chatgpt",
      }),
    ).resolves.toBe("Brouillon abo.");

    const [url, init] = vi.mocked(fetch).mock.calls[0] ?? [];
    expect(url).toBe("https://chatgpt.com/backend-api/codex/responses");
    expect(init?.headers).toEqual(
      expect.objectContaining({
        Accept: "text/event-stream",
        Authorization: `Bearer ${token}`,
        "ChatGPT-Account-ID": "acct-42",
        "OpenAI-Beta": "responses=experimental",
        originator: "codex_cli_rs",
        version: CODEX_CLIENT_VERSION,
      }),
    );
    const body = JSON.parse(String(init?.body)) as {
      input: unknown;
      reasoning?: unknown;
      service_tier?: unknown;
      store: boolean;
      stream: boolean;
    };
    expect(body.store).toBe(false);
    expect(body.stream).toBe(true);
    expect(body.reasoning).toEqual({ effort: "high" });
    expect(body.service_tier).toBe("fast");
    expect(body.input).toEqual([
      {
        content: [{ text: "Écris.", type: "input_text" }],
        role: "user",
        type: "message",
      },
    ]);
  });

  it.each([
    { delta: null, label: "null" },
    { delta: 42, label: "number" },
    { delta: [], label: "array" },
    { delta: {}, label: "object without text" },
    { delta: { text: 42 }, label: "object with non-string text" },
  ])(
    "rejects a streamed $label text delta before returning a valid local tool call",
    async ({ delta }) => {
      const validCall = {
        arguments: '{"markdown":"# Brouillon"}',
        call_id: "call-after-malformed-text-delta",
        name: "create_note",
        type: "response.function_call_arguments.done",
      };
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockResolvedValue(
            new Response(
              [{ delta, type: "response.output_text.delta" }, validCall]
                .map((event) => `data: ${JSON.stringify(event)}`)
                .join("\n\n"),
              { headers: { "content-type": "text/event-stream" }, status: 200 },
            ),
          ),
      );

      await expect(
        completeCodexAgent({
          instructions: "Utilise un outil local.",
          messages: [{ content: "Crée une note.", role: "user" }],
          model: "gpt-5.6-luna",
          token,
          toolChoice: "required",
        }),
      ).rejects.toMatchObject({
        message: "L’assistant n’a pas pu répondre.",
      });
    },
  );

  it("advertises a Codex client version eligible for the current GPT-6 catalog", () => {
    const [major, minor] = CODEX_CLIENT_VERSION.split(".").map(Number);
    expect(major).toBe(0);
    // GPT-6.2 models require client 0.166.0; an older version gets an
    // outdated catalog.
    expect(minor).toBeGreaterThanOrEqual(166);
  });

  it("lists ChatGPT Codex models without sending notes", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            models: [
              {
                default_reasoning_level: "medium",
                display_name: "GPT-5.6 Sol",
                priority: 1,
                service_tiers: [
                  {
                    description: "Priority processing.",
                    id: "fast",
                    name: "Fast",
                  },
                ],
                slug: "gpt-5.6-sol",
                supported_reasoning_levels: [
                  { description: "Faster", effort: "low" },
                  { description: "Balanced", effort: "medium" },
                  { description: "Deeper", effort: "high" },
                  { description: "Maximum", effort: "xhigh" },
                ],
                visibility: "list",
              },
              {
                additional_speed_tiers: ["fast"],
                display_name: "GPT-5.6 Terra",
                priority: 2,
                slug: "gpt-5.6-terra",
                visibility: "list",
              },
              {
                display_name: "GPT-5.6 Luna",
                priority: 3,
                slug: "gpt-5.6-luna",
                visibility: "list",
              },
              {
                display_name: "Hidden engine",
                slug: "internal-engine",
                visibility: "none",
              },
              {
                display_name: "Codex Auto Review",
                slug: "codex-auto-review",
                visibility: "hide",
              },
            ],
          }),
          { status: 200 },
        ),
      ),
    );

    await expect(
      listCodexModels({
        accountId: "acct-42",
        token,
        transport: "chatgpt",
      }),
    ).resolves.toEqual([
      {
        defaultReasoningLevel: "medium",
        id: "gpt-5.6-sol",
        label: "GPT-5.6 Sol",
        reasoningLevels: [
          { id: "low", label: "Faster" },
          { id: "medium", label: "Balanced" },
          { id: "high", label: "Deeper" },
          { id: "xhigh", label: "Maximum" },
        ],
        serviceTiers: [
          { description: "Priority processing.", id: "fast", name: "Fast" },
        ],
      },
      {
        id: "gpt-5.6-terra",
        label: "GPT-5.6 Terra",
        reasoningLevels: [],
        serviceTiers: [{ description: "", id: "fast", name: "fast" }],
      },
      {
        id: "gpt-5.6-luna",
        label: "GPT-5.6 Luna",
        reasoningLevels: [],
        serviceTiers: [],
      },
    ]);
    const [url, init] = vi.mocked(fetch).mock.calls[0] ?? [];
    expect(url).toBe(
      `https://chatgpt.com/backend-api/codex/models?client_version=${CODEX_CLIENT_VERSION}`,
    );
    expect(init?.headers).toEqual(
      expect.objectContaining({
        originator: "codex_cli_rs",
        version: CODEX_CLIENT_VERSION,
      }),
    );
  });

  it("omits models requiring a newer unverified Codex client", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            models: [
              {
                slug: "gpt-6-astra",
                minimal_client_version: "0.153.0",
                visibility: "list",
              },
              {
                slug: "gpt-6.2-sol",
                minimal_client_version: "0.166.0",
                visibility: "list",
              },
              {
                slug: "future-model",
                minimal_client_version: "0.167.0",
                visibility: "list",
              },
            ],
          }),
          { status: 200 },
        ),
      ),
    );

    const models = await listCodexModels({ token, transport: "chatgpt" });
    expect(models.map((model) => model.id).sort()).toEqual([
      "gpt-6-astra",
      "gpt-6.2-sol",
    ]);
  });

  it("does not substitute a hardcoded catalog when Codex returns none", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(JSON.stringify({ models: [] }), { status: 200 }),
        ),
    );

    await expect(
      listCodexModels({ token, transport: "chatgpt" }),
    ).rejects.toThrow("Aucun modèle n’est disponible pour l’assistant.");
  });
});

describe("instance ChatGPT relay transport", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const page = "https://notes.example.test";

  it("lists and answers through the same-origin relay with the ChatGPT headers", async () => {
    vi.stubGlobal("window", { location: { origin: page } });
    const fetchSpy = vi.fn(async (url: string, _init?: RequestInit) =>
      url.includes("/models")
        ? new Response(
            JSON.stringify({
              models: [{ slug: "gpt-6-sol", visibility: "list" }],
            }),
            { status: 200 },
          )
        : new Response(
            'data: {"type":"response.completed","response":{"output_text":"Relayé."}}\n\n',
            { headers: { "content-type": "text/event-stream" }, status: 200 },
          ),
    );
    vi.stubGlobal("fetch", fetchSpy);

    await expect(
      listCodexModels({
        accountId: "acct-42",
        chatgptRelay: true,
        token,
        transport: "chatgpt",
      }),
    ).resolves.toEqual([expect.objectContaining({ id: "gpt-6-sol" })]);
    await expect(
      completeCodexChat({
        accountId: "acct-42",
        chatgptRelay: true,
        instructions: "Rédige.",
        messages: [{ content: "Écris.", role: "user" }],
        model: "gpt-6-sol",
        token,
        transport: "chatgpt",
      }),
    ).resolves.toBe("Relayé.");

    const [modelsUrl, modelsInit] = fetchSpy.mock.calls[0] ?? [];
    expect(modelsUrl).toBe(
      `${page}/v1/assistant/chatgpt/models?client_version=${CODEX_CLIENT_VERSION}`,
    );
    const [responsesUrl, responsesInit] = fetchSpy.mock.calls[1] ?? [];
    expect(responsesUrl).toBe(`${page}/v1/assistant/chatgpt/responses`);
    for (const init of [modelsInit, responsesInit]) {
      expect(init?.credentials).toBe("same-origin");
      expect(init?.headers).toEqual(
        expect.objectContaining({
          Authorization: `Bearer ${token}`,
          "ChatGPT-Account-ID": "acct-42",
          originator: "codex_cli_rs",
          version: CODEX_CLIENT_VERSION,
        }),
      );
    }
  });

  it.each([
    [401, "Session Synapse expirée"],
    [429, "relais ChatGPT de l’instance est occupé"],
    [502, "relais ChatGPT de l’instance n’a pas pu transmettre"],
  ])(
    "tells a relay refusal %i apart from a provider answer",
    async (status, message) => {
      vi.stubGlobal("window", { location: { origin: page } });
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response("", {
              headers: { "synapse-relay-error": "1" },
              status,
            }),
        ),
      );
      const send = () =>
        completeCodexChat({
          chatgptRelay: true,
          instructions: "Rédige.",
          messages: [{ content: "Écris.", role: "user" }],
          model: "gpt-6-sol",
          token,
          transport: "chatgpt",
        });
      await expect(send()).rejects.toThrow(message);
      await expect(
        listCodexModels({ chatgptRelay: true, token, transport: "chatgpt" }),
      ).rejects.toThrow(message);

      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("", { status: 401 })),
      );
      await expect(send()).rejects.toThrow(
        "Clé ou jeton refusé par le fournisseur.",
      );
    },
  );

  it("keeps Platform keys on OpenAI even when a relay flag is passed", async () => {
    vi.stubGlobal("window", { location: { origin: page } });
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ output_text: "Direct." }), {
        headers: { "content-type": "application/json" },
        status: 200,
      }),
    );
    vi.stubGlobal("fetch", fetchSpy);

    await completeCodexChat({
      chatgptRelay: true,
      instructions: "Rédige.",
      messages: [{ content: "Écris.", role: "user" }],
      model: "gpt-6-sol",
      token,
    });
    expect(fetchSpy.mock.calls[0]?.[0]).toBe(CODEX_RESPONSES_URL);
  });

  it("refuses the relay outside an http(s) page before any fetch", async () => {
    vi.stubGlobal("window", { location: { origin: "tauri://localhost" } });
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    await expect(
      completeCodexChat({
        chatgptRelay: true,
        instructions: "Rédige.",
        messages: [{ content: "Écris.", role: "user" }],
        model: "gpt-6-sol",
        token,
        transport: "chatgpt",
      }),
    ).rejects.toThrow("La destination de l’assistant n’est pas autorisée.");
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("assistant transport policy relay routes", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("admits only the ChatGPT provider on the page origin and relay routes", () => {
    vi.stubGlobal("window", {
      location: { origin: "https://notes.example.test" },
    });
    expect(() =>
      assertAllowedAssistantTransport(
        "chatgpt",
        "https://notes.example.test/v1/assistant/chatgpt/responses",
      ),
    ).not.toThrow();
    for (const [providerId, url] of [
      ["codex", "https://notes.example.test/v1/assistant/chatgpt/responses"],
      ["chatgpt", "https://notes.example.test/v1/vaults"],
      ["chatgpt", "https://notes.example.test/v1/assistant/chatgpt/relay"],
      ["chatgpt", "https://evil.example/v1/assistant/chatgpt/responses"],
    ] as const) {
      expect(() => assertAllowedAssistantTransport(providerId, url)).toThrow(
        "La destination de l’assistant n’est pas autorisée.",
      );
    }
  });
});

describe.skip("retired OpenAI-compatible chat completions transport", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const baseUrl = "https://open.bigmodel.cn/api/paas/v4";

  function chatCompletionsToolCallResponse(toolCalls: unknown[]) {
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: { content: "", role: "assistant", tool_calls: toolCalls },
          },
        ],
      }),
      { status: 200 },
    );
  }

  it("disables parallel tool calls and maps tool calls for OpenAI-compatible providers", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        chatCompletionsToolCallResponse([
          {
            function: {
              arguments: '{"markdown":"# Note GLM"}',
              name: "create_note",
            },
            id: "call-glm-1",
            type: "function",
          },
        ]),
      ),
    );

    const response = await completeCodexAgent({
      baseUrl,
      instructions: "Choisis un outil d’écriture.",
      messages: [{ content: "Crée une note.", role: "user" }],
      model: "glm-4.6",
      token,
      toolChoice: "required",
      tools: [
        {
          description: "Crée une note.",
          name: "create_note",
          parameters: { type: "object" },
        },
      ],
    });

    expect(fetch).toHaveBeenCalledWith(
      `${baseUrl}/chat/completions`,
      expect.objectContaining({ method: "POST" }),
    );
    const body = JSON.parse(
      String(vi.mocked(fetch).mock.calls[0]?.[1]?.body),
    ) as {
      parallel_tool_calls?: boolean;
      tool_choice?: string;
      tools?: Array<{ function?: { name?: string }; type?: string }>;
    };
    expect(body.parallel_tool_calls).toBe(false);
    expect(body.tool_choice).toBe("required");
    expect(body.tools?.[0]?.type).toBe("function");
    expect(body.tools?.[0]?.function?.name).toBe("create_note");
    expect(response.functionCalls).toHaveLength(1);
    expect(response.functionCalls[0]?.name).toBe("create_note");
    expect(response.functionCalls[0]?.arguments).toBe(
      '{"markdown":"# Note GLM"}',
    );
  });

  it("rejects an empty chat completions tool call array", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(chatCompletionsToolCallResponse([])),
    );

    await expect(
      completeCodexAgent({
        baseUrl,
        instructions: "Utilise un outil local.",
        messages: [{ content: "Effectue une action.", role: "user" }],
        model: "glm-4.6",
        token,
        toolChoice: "required",
      }),
    ).rejects.toThrow("L’assistant n’a pas pu répondre.");
  });

  it.each([
    { label: "absent", message: {} },
    { label: "null", message: { content: null } },
    { label: "object", message: { content: {} } },
    { label: "empty", message: { content: "" } },
  ])(
    "rejects $label chat completions text without a tool call",
    async ({ message }) => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response(
            JSON.stringify({
              choices: [{ message: { role: "assistant", ...message } }],
            }),
            { status: 200 },
          ),
        ),
      );

      await expect(
        completeCodexAgent({
          baseUrl,
          instructions: "Réponds brièvement.",
          messages: [{ content: "Question.", role: "user" }],
          model: "glm-4.6",
          token,
        }),
      ).rejects.toThrow("L’assistant n’a pas pu répondre.");
    },
  );

  it.each([
    {
      content: { providerPayload: "contenu-objet-fournisseur-distinctif" },
      label: "object",
    },
    { content: ["contenu-tableau-fournisseur-distinctif"], label: "array" },
  ])(
    "rejects a $label chat completions content before returning a valid local tool call without exposing it",
    async ({ content }) => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content,
                    role: "assistant",
                    tool_calls: [
                      {
                        function: { arguments: "{}", name: "create_note" },
                        id: "call-malformed-content",
                        type: "function",
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200 },
          ),
        ),
      );

      const result = await completeCodexAgent({
        baseUrl,
        instructions: "Utilise un outil local.",
        messages: [{ content: "Crée une note.", role: "user" }],
        model: "glm-4.6",
        token,
        toolChoice: "required",
      }).catch((reason: unknown) => reason);

      expect(result).toMatchObject({
        message: "L’assistant n’a pas pu répondre.",
      });
      expect(result).not.toMatchObject({ functionCalls: expect.anything() });
      expect(String(result)).not.toContain("contenu-");
    },
  );

  it.each([
    { label: "text", refusal: "refus-fournisseur-distinctif" },
    {
      label: "structured value",
      refusal: { reason: "refus-fournisseur-structure-distinctif" },
    },
  ])(
    "rejects a $label chat completions refusal before returning a valid local tool call without exposing it",
    async ({ refusal }) => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    refusal,
                    role: "assistant",
                    tool_calls: [
                      {
                        function: { arguments: "{}", name: "create_note" },
                        id: "call-refused-tool",
                        type: "function",
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200 },
          ),
        ),
      );

      const result = await completeCodexAgent({
        baseUrl,
        instructions: "Utilise un outil local.",
        messages: [{ content: "Crée une note.", role: "user" }],
        model: "glm-4.6",
        token,
        toolChoice: "required",
      }).catch((reason: unknown) => reason);

      expect(result).toMatchObject({
        message: "L’assistant n’a pas pu répondre.",
      });
      expect(result).not.toMatchObject({ functionCalls: expect.anything() });
      expect(String(result)).not.toContain("refus-fournisseur-");
    },
  );

  it.each([
    { label: "absent", message: {} },
    { label: "null", message: { content: null } },
  ])(
    "accepts $label chat completions content with a valid local tool call",
    async ({ message }) => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    ...message,
                    role: "assistant",
                    tool_calls: [
                      {
                        function: { arguments: "{}", name: "create_note" },
                        id: "call-nullable-content",
                        type: "function",
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200 },
          ),
        ),
      );

      await expect(
        completeCodexAgent({
          baseUrl,
          instructions: "Utilise un outil local.",
          messages: [{ content: "Crée une note.", role: "user" }],
          model: "glm-4.6",
          token,
          toolChoice: "required",
        }),
      ).resolves.toMatchObject({
        functionCalls: [
          {
            arguments: "{}",
            callId: "call-nullable-content",
            name: "create_note",
          },
        ],
        text: "",
      });
    },
  );

  it.each([
    { label: "absent", message: {} },
    { label: "null", message: { refusal: null } },
  ])(
    "accepts $label chat completions refusal with a valid local tool call",
    async ({ message }) => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    ...message,
                    role: "assistant",
                    tool_calls: [
                      {
                        function: { arguments: "{}", name: "create_note" },
                        id: "call-nullable-refusal",
                        type: "function",
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200 },
          ),
        ),
      );

      await expect(
        completeCodexAgent({
          baseUrl,
          instructions: "Utilise un outil local.",
          messages: [{ content: "Crée une note.", role: "user" }],
          model: "glm-4.6",
          token,
          toolChoice: "required",
        }),
      ).resolves.toMatchObject({
        functionCalls: [
          {
            arguments: "{}",
            callId: "call-nullable-refusal",
            name: "create_note",
          },
        ],
        text: "",
      });
    },
  );

  it.each(["custom", undefined])(
    "rejects a tool call whose type is not function",
    async (type) => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          chatCompletionsToolCallResponse([
            {
              function: {
                arguments: '{"markdown":"# Note refusée"}',
                name: "create_note",
              },
              id: "call-non-function",
              ...(type === undefined ? {} : { type }),
            },
          ]),
        ),
      );

      await expect(
        completeCodexAgent({
          baseUrl,
          instructions: "Utilise un outil local.",
          messages: [{ content: "Crée une note.", role: "user" }],
          model: "glm-4.6",
          token,
          toolChoice: "required",
        }),
      ).rejects.toThrow("L’assistant n’a pas pu répondre.");
    },
  );

  it.each(["", "   "])(
    "rejects a function tool call with blank arguments",
    async (argumentsValue) => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          chatCompletionsToolCallResponse([
            {
              function: { arguments: argumentsValue, name: "create_note" },
              id: "call-blank-arguments",
              type: "function",
            },
          ]),
        ),
      );

      await expect(
        completeCodexAgent({
          baseUrl,
          instructions: "Utilise un outil local.",
          messages: [{ content: "Crée une note.", role: "user" }],
          model: "glm-4.6",
          token,
          toolChoice: "required",
        }),
      ).rejects.toThrow("L’assistant n’a pas pu répondre.");
    },
  );

  it.each([
    {
      argumentsValue: "fournisseur-arguments-non-json-distinctifs",
      label: "non-JSON text",
    },
    {
      argumentsValue: '"fournisseur-arguments-json-string"',
      label: "a JSON string",
    },
    {
      argumentsValue: '["fournisseur-arguments-json-array"]',
      label: "a JSON array",
    },
    { argumentsValue: "null", label: "JSON null" },
  ])(
    "rejects $label tool arguments before returning a local action without exposing them",
    async ({ argumentsValue }) => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          chatCompletionsToolCallResponse([
            {
              function: { arguments: argumentsValue, name: "create_note" },
              id: "call-invalid-json-arguments",
              type: "function",
            },
          ]),
        ),
      );

      const result = await completeCodexAgent({
        baseUrl,
        instructions: "Utilise un outil local.",
        messages: [{ content: "Crée une note.", role: "user" }],
        model: "glm-4.6",
        token,
        toolChoice: "required",
      }).catch((reason: unknown) => reason);

      expect(result).toMatchObject({
        message: "L’assistant n’a pas pu répondre.",
      });
      expect(String(result)).not.toContain(argumentsValue);
    },
  );

  it("rejects several tool calls with a fixed local error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        chatCompletionsToolCallResponse([
          {
            function: {
              arguments: '{"markdown":"# Première"}',
              name: "create_note",
            },
            id: "call-glm-2",
            type: "function",
          },
          {
            function: {
              arguments: '{"markdown":"# Deuxième"}',
              name: "create_note",
            },
            id: "call-glm-3",
            type: "function",
          },
        ]),
      ),
    );

    await expect(
      completeCodexAgent({
        baseUrl,
        instructions: "Choisis un outil d’écriture.",
        messages: [{ content: "Crée deux notes.", role: "user" }],
        model: "glm-4.6",
        token,
        toolChoice: "required",
      }),
    ).rejects.toThrow("L’assistant a fourni plusieurs actions.");
  });

  it("rejects tool calls from a non-assistant chat completions message", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: "",
                  role: "user",
                  tool_calls: [
                    {
                      function: { arguments: "{}", name: "create_note" },
                      id: "call-user-1",
                      type: "function",
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        ),
      ),
    );

    await expect(
      completeCodexAgent({
        baseUrl,
        instructions: "Utilise un outil local.",
        messages: [{ content: "Effectue une action.", role: "user" }],
        model: "glm-4.6",
        token,
        toolChoice: "required",
      }),
    ).rejects.toThrow("L’assistant n’a pas pu répondre.");
  });

  it("rejects text from a non-assistant chat completions message", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: "Texte de fixture non sensible.",
                  role: "user",
                },
              },
            ],
          }),
          { status: 200 },
        ),
      ),
    );

    await expect(
      completeCodexAgent({
        baseUrl,
        instructions: "Réponds brièvement.",
        messages: [{ content: "Question.", role: "user" }],
        model: "glm-4.6",
        token,
      }),
    ).rejects.toThrow("L’assistant n’a pas pu répondre.");
  });

  it("rejects a malformed tool call mixed with a valid call", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        chatCompletionsToolCallResponse([
          {
            function: {
              arguments: "{}",
              name: "create_note",
            },
            id: "call-valid",
            type: "function",
          },
          {
            function: {},
            id: "call-incomplete",
            type: "function",
          },
        ]),
      ),
    );

    await expect(
      completeCodexAgent({
        baseUrl,
        instructions: "Utilise un outil local.",
        messages: [{ content: "Effectue une action.", role: "user" }],
        model: "glm-4.6",
        token,
        toolChoice: "required",
      }),
    ).rejects.toThrow("L’assistant n’a pas pu répondre.");
  });

  it.each([
    { choices: ["not a choice"] },
    { choices: [{ message: ["not a message"] }] },
  ])(
    "rejects a malformed chat completions choice envelope",
    async (responseBody) => {
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockResolvedValue(
            new Response(JSON.stringify(responseBody), { status: 200 }),
          ),
      );

      await expect(
        completeCodexAgent({
          baseUrl,
          instructions: "Réponds brièvement.",
          messages: [{ content: "Question.", role: "user" }],
          model: "glm-4.6",
          token,
        }),
      ).rejects.toThrow("L’assistant n’a pas pu répondre.");
    },
  );

  it("rejects text mixed with a local tool call from OpenAI-compatible providers", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: "Une action est prête.",
                  role: "assistant",
                  tool_calls: [
                    {
                      function: { arguments: "{}", name: "create_note" },
                      id: "call-mixed-1",
                      type: "function",
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        ),
      ),
    );

    await expect(
      completeCodexAgent({
        baseUrl,
        instructions: "Utilise un outil local.",
        messages: [{ content: "Effectue une action.", role: "user" }],
        model: "glm-4.6",
        token,
        toolChoice: "required",
      }),
    ).rejects.toThrow("L’assistant n’a pas pu répondre.");
  });

  it("rejects ambiguous choices from OpenAI-compatible providers", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            choices: [
              { message: { content: "Réponse alternative." } },
              { message: { tool_calls: [{}] } },
            ],
          }),
          { status: 200 },
        ),
      ),
    );

    await expect(
      completeCodexAgent({
        baseUrl,
        instructions: "Réponds brièvement.",
        messages: [{ content: "Question.", role: "user" }],
        model: "glm-4.6",
        token,
      }),
    ).rejects.toThrow("L’assistant n’a pas pu répondre.");
  });
});
