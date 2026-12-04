
import { createServer } from "node:http";
import { readFile, readFileSync, existsSync } from "node:fs";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL(".", import.meta.url));
const port = Number(process.env.PORT) || 3000;

// Read the local .env file without printing its contents.
if (existsSync(resolve(root, ".env"))) {
  const envFile = readFileSync(resolve(root, ".env"), "utf8");

  for (const line of envFile.split(/\r?\n/)) {
    const match = line.match(
      /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/
    );

    if (!match || match[1] in process.env) continue;

    process.env[match[1]] = match[2].replace(
      /^(?:"([\s\S]*)"|'([\s\S]*)')$/,
      (_, doubleQuoted, singleQuoted) =>
        doubleQuoted ?? singleQuoted
    );
  }
}

// Load menu and AI instructions.
const menu = JSON.parse(
  readFileSync(
    resolve(root, "knowledge/restaurant-menu.json"),
    "utf8"
  )
);

const instructions = readFileSync(
  resolve(root, "knowledge/bitebuddy-instructions.txt"),
  "utf8"
).trim();

const responseSchema = {
  type: "object",
  properties: {
    reply: {
      type: "string",
      description: "A concise response for the visitor.",
    },
    recommendationIds: {
      type: "array",
      items: { type: "integer" },
      description:
        "Zero, one, or two IDs from the supplied menu.",
    },
  },
  required: ["reply", "recommendationIds"],
};

// Send JSON response.
function sendJson(response, status, data) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });

  response.end(JSON.stringify(data));
}

// Read request body.
function readRequestBody(request) {
  return new Promise((resolveBody, reject) => {
    let body = "";

    request.setEncoding("utf8");

    request.on("data", (chunk) => {
      body += chunk;

      if (body.length > 24000) {
        reject(new Error("Request too large"));
        request.destroy();
      }
    });

    request.on("end", () => resolveBody(body));
    request.on("error", reject);
  });
}

// Extract Gemini text output.
function getOutputText(steps) {
  return steps
    .filter(
      (step) =>
        step?.type === "model_output" &&
        Array.isArray(step.content)
    )
    .flatMap((step) => step.content)
    .filter(
      (part) =>
        part?.type === "text" &&
        typeof part.text === "string"
    )
    .map((part) => part.text)
    .join("\n");
}

// Get previous user messages from conversation history.
function getUserMessages(history) {
  return history
    .filter(
      (step) =>
        step?.type === "user_input" &&
        Array.isArray(step.content)
    )
    .flatMap((step) => step.content)
    .filter(
      (part) =>
        part?.type === "text" &&
        typeof part.text === "string"
    )
    .map((part) => part.text);
}

// Detect and remember the latest budget.
function getBudgetLimit(history) {
  const messages = getUserMessages(history);

  let budget = null;

  const budgetPatterns = [
    /(?:under|below|less\s+than|within|up\s+to|upto|max(?:imum)?|budget(?:\s+(?:of|is|to))?|increase\s+(?:my\s+)?budget\s+to|set\s+(?:my\s+)?budget\s+to)\s*[:=]?\s*(?:₹|rs\.?\s*)?(\d{2,5})/gi,

    /(?:₹|rs\.?\s*)(\d{2,5})\s*(?:budget|max(?:imum)?)/gi,
  ];

  for (const message of messages) {
    for (const pattern of budgetPatterns) {
      const matches = [...message.matchAll(pattern)];

      if (matches.length > 0) {
        const lastMatch = matches[matches.length - 1];
        const amount = Number(lastMatch[1]);

        if (amount >= 1 && amount <= 100000) {
          budget = amount;
        }
      }
    }
  }

  return budget;
}

// Validate AI recommendations using actual menu prices.
function validateRecommendations(answer, history) {
  const budgetLimit = getBudgetLimit(history);

  const requestedIds = Array.isArray(answer.recommendationIds)
    ? [...new Set(answer.recommendationIds)].filter(
        (id) => Number.isInteger(id)
      )
    : [];

  // Only use IDs that exist in the real menu.
  const requestedItems = requestedIds
    .map((id) => menu.find((item) => item.id === id))
    .filter(Boolean);

  // Find items that exceed the user's budget.
  const excludedItems =
    budgetLimit !== null
      ? requestedItems.filter(
          (item) => Number(item.priceINR) > budgetLimit
        )
      : [];

  // Keep only items within the budget.
  const validItems = requestedItems
    .filter(
      (item) =>
        budgetLimit === null ||
        Number(item.priceINR) <= budgetLimit
    )
    .slice(0, 2);

  let reply = answer.reply.slice(0, 1600);

  // Correct the response if AI selected an expensive item.
  if (excludedItems.length > 0) {
    const excludedNames = excludedItems
      .map(
        (item) =>
          `${item.name} (₹${item.priceINR})`
      )
      .join(", ");

    if (validItems.length > 0) {
      const alternatives = validItems
        .map(
          (item) =>
            `${item.name} (₹${item.priceINR})`
        )
        .join(" and ");

      reply =
        `${excludedNames} is above your ₹${budgetLimit} budget. ` +
        `You can try ${alternatives} instead.`;
    } else {
      reply =
        `${excludedNames} is above your ₹${budgetLimit} budget. ` +
        `Please choose another dish within your budget.`;
    }
  }

  return {
    reply,
    recommendationIds: validItems.map((item) => item.id),
    budgetLimit,
  };
}

// Main chatbot API.
async function handleChat(request, response) {
  const apiKey = process.env.GEMINI_API_KEY;

  if (!apiKey) {
    return sendJson(response, 503, {
      error:
        "Gemini isn't connected yet. Add your key to the .env file, then restart the server.",
    });
  }

  let body;

  try {
    body = JSON.parse(await readRequestBody(request));
  } catch {
    return sendJson(response, 400, {
      error: "Please send a valid chat message.",
    });
  }

  const message =
    typeof body?.message === "string"
      ? body.message.trim()
      : "";

  const history = Array.isArray(body?.history)
    ? body.history
    : [];

  if (!message || message.length > 1000) {
    return sendJson(response, 400, {
      error:
        "Messages must be between 1 and 1,000 characters.",
    });
  }

  if (
    history.length > 48 ||
    history.some(
      (step) =>
        !step ||
        typeof step !== "object" ||
        typeof step.type !== "string"
    )
  ) {
    return sendJson(response, 400, {
      error: "Please start a new chat and try again.",
    });
  }

  // Ensure the latest message is included in history.
  // The frontend currently adds it before calling this API.
  const lastUserMessages = getUserMessages(history);
  const lastMessage =
    lastUserMessages[lastUserMessages.length - 1];

  const conversationHistory = [...history];

  if (lastMessage !== message) {
    conversationHistory.push({
      type: "user_input",
      content: [{ type: "text", text: message }],
    });
  }

  // Add menu and instructions to Gemini.
  const systemInstruction = `
${instructions}

STRICT SERVER-SIDE BUDGET RULES:
- Use only the supplied menu.
- Check actual priceINR for every recommended dish.
- Never recommend an item above the user's latest budget.
- Remember the latest budget from conversation history.
- If the user changes their budget, use the new amount.
- Never invent or change food prices.
- Return only valid menu IDs.
- Return zero, one, or two recommendations.
- If no suitable dish is available, ask a follow-up question.

SAMPLE MENU KNOWLEDGE:
${JSON.stringify(menu)}
`;

  let geminiResponse;

  try {
    geminiResponse = await fetch(
      "https://generativelanguage.googleapis.com/v1beta/interactions",
      {
        method: "POST",
        signal: AbortSignal.timeout(30000),

        headers: {
          "content-type": "application/json",
          "x-goog-api-key": apiKey,
        },

        body: JSON.stringify({
          model: "gemini-3.5-flash-lite",
          store: false,
          system_instruction: systemInstruction,

          // Send the complete conversation.
          input: conversationHistory,

          response_format: {
            type: "text",
            mime_type: "application/json",
            schema: responseSchema,
          },
        }),
      }
    );
  } catch (error) {
    console.error("Gemini request failed:", error);
    console.error("Underlying cause:", error.cause);

    return sendJson(response, 502, {
      error:
        "Gemini request timed out or could not connect. Check the VS Code terminal.",
    });
  }

  if (!geminiResponse.ok) {
    const details = await geminiResponse.text();

    console.error(
      "Gemini API error:",
      geminiResponse.status,
      details
    );

    if (
      geminiResponse.status === 401 ||
      geminiResponse.status === 403
    ) {
      return sendJson(response, 502, {
        error:
          "Gemini rejected the key. Check GEMINI_API_KEY in your .env file.",
      });
    }

    if (geminiResponse.status === 429) {
      return sendJson(response, 429, {
        error:
          "The Gemini request limit was reached. Wait a little and try again.",
      });
    }

    return sendJson(response, 502, {
      error:
        "Gemini couldn't answer just now. Please try again.",
    });
  }

  let result;

  try {
    result = await geminiResponse.json();
  } catch {
    return sendJson(response, 502, {
      error: "Gemini returned an unreadable response.",
    });
  }

  const steps = Array.isArray(result?.steps)
    ? result.steps
    : [];

  let answer;

  try {
    answer = JSON.parse(getOutputText(steps));
  } catch {
    return sendJson(response, 502, {
      error:
        "BiteBuddy couldn't format its answer. Please try again.",
    });
  }

  if (
    typeof answer?.reply !== "string" ||
    !Array.isArray(answer?.recommendationIds)
  ) {
    return sendJson(response, 502, {
      error:
        "BiteBuddy couldn't format its answer. Please try again.",
    });
  }

  // Final server-side validation.
  const validated = validateRecommendations(
    answer,
    conversationHistory
  );

  return sendJson(response, 200, {
    reply: validated.reply,
    recommendationIds: validated.recommendationIds,
    steps,
  });
}

// HTTP server.
const server = createServer(async (request, response) => {
  const pathname = new URL(
    request.url,
    `http://${request.headers.host || "localhost"}`
  ).pathname;

  if (
    request.method === "GET" &&
    pathname === "/api/health"
  ) {
    return sendJson(response, 200, {
      configured: Boolean(process.env.GEMINI_API_KEY),
    });
  }

  if (
    request.method === "POST" &&
    pathname === "/api/chat"
  ) {
    return handleChat(request, response);
  }

  if (
    request.method === "GET" &&
    (pathname === "/" || pathname === "/index.html")
  ) {
    return readFile(
      resolve(root, "index.html"),
      (error, html) => {
        if (error) {
          return sendJson(response, 500, {
            error: "The homepage could not be loaded.",
          });
        }

        response.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-cache",
        });

        response.end(html);
      }
    );
  }

  const extension = extname(pathname);

  if (
    request.method === "GET" &&
    extension &&
    !pathname.includes(".." + sep)
  ) {
    return readFile(
      resolve(root, `.${pathname}`),
      (error, file) => {
        if (error) {
          return sendJson(response, 404, {
            error: "File not found.",
          });
        }

        const type =
          extension === ".css"
            ? "text/css; charset=utf-8"
            : extension === ".js"
              ? "text/javascript; charset=utf-8"
              : "application/octet-stream";

        response.writeHead(200, {
          "content-type": type,
        });

        response.end(file);
      }
    );
  }

  response.writeHead(404, {
    "content-type": "text/plain; charset=utf-8",
  });

  response.end("Not found");
});

// Start server.
server.listen(port, "127.0.0.1", () => {
  console.log(
    `BiteBuddy is running at http://localhost:${port}`
  );

  console.log(
    "Your Gemini API key is loaded on the server and is not sent to the webpage."
  );
});
