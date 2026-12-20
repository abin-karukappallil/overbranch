import { router, protectedProcedure } from '../init';
import { z } from 'zod';
import { TRPCError } from '@trpc/server';

const BACKEND_URL = (
  process.env.NEXT_PUBLIC_BACKEND_URL ||
  process.env.BACKEND_URL ||
  "http://localhost:8000"
).replace(/\/$/, "");

export interface ModelOption {
  id: string;
  label: string;
  default?: boolean;
}

export interface ProviderGroup {
  name: string;
  models: ModelOption[];
}

export const aiRouter = router({
  models: protectedProcedure.query(async () => {
    try {
      const res = await fetch(`${BACKEND_URL}/api/models`, {
        cache: "no-store",
      });
      if (res.ok) {
        const data = await res.json();
        const providers: ProviderGroup[] = Array.isArray(data)
          ? data
          : Array.isArray(data?.providers)
          ? data.providers
          : [];

        const defaultModel: string =
          data?.default_model || providers.flatMap((group) => group.models).find((model) => model.default)?.id || "";

        return {
          providers,
          defaultModel,
        };
      }
    } catch (err: any) {
      console.error("Error fetching models from backend via tRPC:", err);
    }

    return {
      providers: [] as ProviderGroup[],
      defaultModel: "",
    };
  }),

  analyzeFile: protectedProcedure
    .input(
      z.object({
        filename: z.string(),
        fileBase64: z.string(),
        mimeType: z.string().optional(),
        prompt: z.string().min(1),
        model: z.string().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      try {
        const buffer = Buffer.from(input.fileBase64, 'base64');
        const blob = new Blob([buffer], { type: input.mimeType || 'application/octet-stream' });
        const formData = new FormData();
        formData.append('file', blob, input.filename);
        formData.append('prompt', input.prompt);
        if (input.model) formData.append('model', input.model);
        formData.append('stream', 'false');

        const token = (ctx.session as any)?.session?.token || (ctx.session as any)?.token || "";
        const res = await fetch(`${BACKEND_URL}/api/ai/analyze-file`, {
          method: 'POST',
          headers: {
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            ...(ctx.user?.id ? { 'X-User-Id': ctx.user.id } : {}),
          },
          body: formData,
        });

        if (!res.ok) {
          const errText = await res.text();
          let parsed = errText;
          try {
            const j = JSON.parse(errText);
            parsed = j.detail || j.error || errText;
          } catch (_) {}
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: parsed || 'File analysis failed',
          });
        }

        const data = await res.json();
        return data;
      } catch (err: any) {
        if (err instanceof TRPCError) throw err;
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: err?.message || 'File analysis failed',
        });
      }
    }),
});
