import { trpcClient } from "@/trpc/client";
import { authFetch } from "@/lib/api-client";

export interface FileAnalysisUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export interface FileAnalysisResponse {
  success: boolean;
  filename: string;
  mimeType: string;
  analysis: string;
  usage?: FileAnalysisUsage;
  provider?: string;
  error?: string;
}

export interface AnalyzeFileOptions {
  file: File;
  prompt: string;
  model?: string;
  stream?: boolean;
  onChunk?: (chunkText: string) => void;
  signal?: AbortSignal;
}

const BACKEND_URL = (
  process.env.NEXT_PUBLIC_BACKEND_URL ||
  process.env.BACKEND_URL ||
  "http://localhost:8000"
).replace(/\/$/, "");

/**
 * Reusable client function for sending uploaded files + custom prompts
 * to the configured model via OverBranch's protected tRPC file analysis procedure.
 */
export async function analyzeFile(options: AnalyzeFileOptions): Promise<FileAnalysisResponse> {
  const { file, prompt, model, stream = true, onChunk, signal } = options;

  // If streaming is requested and onChunk handler is supplied, stream from backend directly
  if (stream && onChunk) {
    const formData = new FormData();
    formData.append("file", file);
    formData.append("prompt", prompt);
    if (model) {
      formData.append("model", model);
    }
    formData.append("stream", "true");

    const response = await authFetch(`${BACKEND_URL}/api/ai/analyze-file`, {
      method: "POST",
      body: formData,
      signal,
    });

    if (!response.ok) {
      let errorText = "";
      try {
        const errJson = await response.json();
        errorText = errJson.error || errJson.detail || `Server returned HTTP ${response.status}`;
      } catch {
        errorText = await response.text();
      }
      throw new Error(errorText || `Analysis request failed with status ${response.status}`);
    }

    const contentType = response.headers.get("content-type") || "";
    if (contentType.includes("text/event-stream") && response.body) {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let accumulatedText = "";
      let finalUsage: FileAnalysisUsage | undefined = undefined;
      let buffer = "";

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() || ""; // Keep partial line in buffer

          for (const line of lines) {
            const trimmed = line.trim();
            if (trimmed.startsWith("data: ")) {
              const dataStr = trimmed.substring(6).trim();
              if (!dataStr) continue;

              let data;
              try {
                data = JSON.parse(dataStr);
              } catch (error) {
                console.warn("Failed to parse SSE data chunk:", error);
                continue;
              }
              if (data.error) {
                throw new Error(data.detail || "Error during streaming analysis.");
              }
              if (data.chunk) {
                accumulatedText += data.chunk;
                onChunk(data.chunk);
              }
              if (data.done && data.usage) {
                finalUsage = data.usage;
              }
            }
          }
        }
      } finally {
        reader.releaseLock();
      }

      return {
        success: true,
        filename: file.name,
        mimeType: file.type || "application/octet-stream",
        analysis: accumulatedText,
        usage: finalUsage,
      };
    }
  }

  // Use protected tRPC mutation for file analysis
  const arrayBuffer = await file.arrayBuffer();
  const fileBase64 = Buffer.from(arrayBuffer).toString("base64");

  const result: any = await trpcClient.ai.analyzeFile.mutate({
    filename: file.name,
    fileBase64,
    mimeType: file.type || "application/octet-stream",
    prompt,
    model,
  });

  return {
    success: result.success ?? true,
    filename: file.name,
    mimeType: file.type || "application/octet-stream",
    analysis: result.analysis || result.result || "",
    usage: result.usage,
    provider: result.provider,
  };
}

