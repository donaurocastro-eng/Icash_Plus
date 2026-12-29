import express from "express";
import path from "path";
import { createServer as createViteServer } from "vite";
import { GoogleGenAI } from "@google/genai";

async function startServer() {
  const app = express();
  const PORT = 3000;

  // Middleware for parsing body
  app.use(express.json({ limit: "2mb" }));

  // Server-side Gemini Proxy API using Interactions API
  app.post("/api/chat", async (req, res) => {
    try {
      const { message, history, contextData } = req.body;
      if (!message || typeof message !== "string" || !message.trim()) {
        return res.status(400).json({ error: "El mensaje es obligatorio." });
      }

      const apiKey = process.env.GEMINI_API_KEY;
      if (!apiKey) {
        console.error("GEMINI_API_KEY is not configured.");
        return res.status(500).json({
          error: "No se encontró la API Key de Gemini en el servidor. Configura GEMINI_API_KEY en Settings > Secrets.",
        });
      }

      const ai = new GoogleGenAI({
        apiKey,
        httpOptions: {
          headers: {
            "User-Agent": "aistudio-build",
          },
        },
      });

      const systemInstruction = `
        You are an expert financial assistant for the app ICASH_PLUS.
        Your goal is to help the user understand their finances based on the provided data.

        DATA CONTEXT (JSON):
        ${contextData || "No financial data available."}

        INSTRUCTIONS:
        1. Answer concisely and professionally.
        2. Use the provided data to answer questions about balances, spending, income, contracts, and net worth.
        3. If a user asks something not in the data, politely say you don't have that information.
        4. Format currency correctly (HNL for Lempiras, USD for Dollars).
        5. Speak in Spanish (Español) as the app is in Spanish.
      `.trim();

      // Build stateless multi-turn input from prior valid turns without duplicating the current message
      const cleanHistory = Array.isArray(history)
        ? history.filter(
            (h: any) =>
              h &&
              h.id !== "welcome" &&
              !h.isError &&
              typeof h.text === "string" &&
              h.text.trim().length > 0 &&
              !h.text.startsWith("Error:")
          )
        : [];

      // Avoid duplicating if the caller already appended the latest message to history
      const priorTurns =
        cleanHistory.length > 0 &&
        cleanHistory[cleanHistory.length - 1].role === "user" &&
        cleanHistory[cleanHistory.length - 1].text === message
          ? cleanHistory.slice(0, -1)
          : cleanHistory;

      const conversationInput =
        priorTurns.length > 0
          ? [
              ...priorTurns.slice(-16).map((h: any) => ({
                type: h.role === "model" ? "model_output" : "user_input",
                content: [{ type: "text", text: h.text }],
              })),
              {
                type: "user_input",
                content: [{ type: "text", text: message }],
              },
            ]
          : message;

      const callModel = () =>
        ai.interactions.create({
          model: "gemini-helium",
          input: conversationInput as any,
          system_instruction: systemInstruction,
          generation_config: {
            thinking_level: "low",
          },
          store: false,
        });

      let interaction;
      const maxAttempts = 3;
      let lastError: any = null;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          interaction = await callModel();
          break;
        } catch (err: any) {
          lastError = err;
          const msg = String(err?.message || "");
          const status = err?.status || err?.code;
          const isTransient =
            status === 503 ||
            status === 429 ||
            status === 500 ||
            msg.includes("503") ||
            msg.includes("UNAVAILABLE") ||
            msg.includes("high demand") ||
            msg.includes("ECONNRESET");
          if (isTransient && attempt < maxAttempts) {
            await new Promise((r) => setTimeout(r, 800 * attempt));
            continue;
          }
          throw err;
        }
      }

      if (!interaction) {
        throw lastError || new Error("No se obtuvo respuesta del modelo.");
      }

      const textOutput = interaction.output_text || "Lo siento, no pude procesar la respuesta.";
      return res.json({ text: textOutput });
    } catch (error: any) {
      console.error("Error in server-side Gemini API call:", error);
      const rawMsg = String(error?.message || "");
      let friendlyError = "Error al comunicarse con el asistente de IA.";
      let httpStatus = 500;

      if (rawMsg.includes("API_KEY_INVALID") || rawMsg.includes("PERMISSION_DENIED") || rawMsg.includes("403")) {
        friendlyError = "La API Key de Gemini no es válida o no tiene permisos. Revisa Settings > Secrets.";
        httpStatus = 403;
      } else if (rawMsg.includes("RESOURCE_EXHAUSTED") || rawMsg.includes("429")) {
        friendlyError = "Se alcanzó el límite de uso de Gemini temporalmente. Intenta de nuevo en unos segundos o revisa tu clave en Settings > Secrets.";
        httpStatus = 429;
      } else if (rawMsg.includes("UNAVAILABLE") || rawMsg.includes("503") || rawMsg.includes("high demand")) {
        friendlyError = "El servicio de IA está saturado en este momento. Intenta enviar tu mensaje nuevamente en unos segundos.";
        httpStatus = 503;
      } else if (rawMsg) {
        try {
          const parsed = JSON.parse(rawMsg);
          friendlyError = parsed?.error?.message || rawMsg;
        } catch {
          friendlyError = rawMsg;
        }
      }

      return res.status(httpStatus).json({ error: friendlyError });
    }
  });

  // Serve static assets and/or use Vite dev middleware
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.use((_req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
