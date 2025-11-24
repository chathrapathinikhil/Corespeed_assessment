import "jsr:@std/dotenv/load";

import {
  AnthropicModelProvider,
  createZypherContext,
  ZypherAgent,
} from "@corespeed/zypher";
import { eachValueFrom } from "rxjs-for-await";

// Helper function to safely get environment variables
function getRequiredEnv(name: string): string {
  const value = Deno.env.get(name);
  if (!value) {
    throw new Error(`Environment variable ${name} is not set`);
  }
  return value;
}

// Fix for Windows: Set HOME from USERPROFILE if HOME is not set
if (!Deno.env.get("HOME")) {
  const userProfile = Deno.env.get("USERPROFILE");
  if (userProfile) {
    Deno.env.set("HOME", userProfile);
  }
}

// Initialize the agent execution context
const zypherContext = await createZypherContext(Deno.cwd());

// Create the agent with your preferred LLM provider
const agent = new ZypherAgent(
  zypherContext,
  new AnthropicModelProvider({
    apiKey: getRequiredEnv("ANTHROPIC_API_KEY"),
  })
);

// Register and connect to an MCP server to give the agent web crawling capabilities
await agent.mcp.registerServer({
  id: "firecrawl",
  type: "command",
  command: {
    command: "npx",
    args: ["-y", "firecrawl-mcp"],
    env: {
      FIRECRAWL_API_KEY: getRequiredEnv("FIRECRAWL_API_KEY"),
    },
  },
});

// Start HTTP server
const port = 8000;
const server = Deno.serve({ port }, async (req) => {
  const url = new URL(req.url);

  // Serve the frontend HTML
  if (url.pathname === "/" || url.pathname === "/index.html") {
    try {
      const html = await Deno.readTextFile("./index.html");
      return new Response(html, {
        headers: { "Content-Type": "text/html" },
      });
    } catch {
      return new Response("index.html not found", { status: 404 });
    }
  }

  // API endpoint for chat
  if (url.pathname === "/api/chat" && req.method === "POST") {
    try {
      const { message, model = "claude-sonnet-4-20250514" } = await req.json();

      if (!message) {
        return new Response(JSON.stringify({ error: "Message is required" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }

      // Create a readable stream for Server-Sent Events
      const stream = new ReadableStream({
        async start(controller) {
          const encoder = new TextEncoder();

          try {
            // Run the task and stream events
            const event$ = agent.runTask(message, model);

            // Helper function to extract text content from events
            function extractText(event: any): string | null {
              // Check for direct string
              if (typeof event === "string" && event.trim().length > 0) {
                return event;
              }

              if (!event || typeof event !== "object") return null;

              // Priority 1: Check common direct text fields
              const directFields = [
                "text",
                "content",
                "message",
                "response",
                "result",
                "answer",
                "output",
                "delta",
                "content_delta",
              ];
              for (const field of directFields) {
                if (
                  event[field] &&
                  typeof event[field] === "string" &&
                  event[field].trim().length > 0
                ) {
                  return event[field];
                }
              }

              // Priority 2: Check content array
              if (event.content && Array.isArray(event.content)) {
                const texts: string[] = [];
                for (const item of event.content) {
                  if (typeof item === "string" && item.trim().length > 0) {
                    texts.push(item);
                  } else if (item && typeof item === "object") {
                    if (item.text && typeof item.text === "string")
                      texts.push(item.text);
                    if (item.content && typeof item.content === "string")
                      texts.push(item.content);
                    if (item.type === "text" && item.text)
                      texts.push(item.text);
                  }
                }
                if (texts.length > 0) {
                  return texts.join("");
                }
              }

              // Priority 3: Check nested message/content structures
              if (event.type === "message" || event.type === "content") {
                if (event.content) {
                  if (typeof event.content === "string") return event.content;
                  if (Array.isArray(event.content)) {
                    const texts = event.content
                      .map((c: any) => {
                        if (typeof c === "string") return c;
                        if (c?.text) return c.text;
                        if (c?.content && typeof c.content === "string")
                          return c.content;
                        return "";
                      })
                      .filter((t: string) => t.trim().length > 0);
                    if (texts.length > 0) return texts.join("");
                  }
                }
              }

              // Priority 4: Recursively search for text in parts array or similar
              if (event.parts && Array.isArray(event.parts)) {
                const texts: string[] = [];
                for (const part of event.parts) {
                  if (typeof part === "string") texts.push(part);
                  else if (part?.text) texts.push(part.text);
                  else if (part?.content) {
                    if (typeof part.content === "string")
                      texts.push(part.content);
                    else if (Array.isArray(part.content)) {
                      for (const c of part.content) {
                        if (typeof c === "string") texts.push(c);
                        else if (c?.text) texts.push(c.text);
                      }
                    }
                  }
                }
                if (texts.length > 0) return texts.join("");
              }

              // Priority 5: Check for role/content structure (common in chat completions)
              if (event.role === "assistant" && event.content) {
                if (typeof event.content === "string") return event.content;
                if (Array.isArray(event.content)) {
                  const texts = event.content
                    .map((c: any) => {
                      if (typeof c === "string") return c;
                      if (c?.text) return c.text;
                      if (c?.type === "text" && c.text) return c.text;
                      return "";
                    })
                    .filter((t: string) => t.trim().length > 0);
                  if (texts.length > 0) return texts.join("");
                }
              }

              // Priority 6: Deep search for any string values in the object
              // This is a fallback to catch any text we might have missed
              function deepSearchForText(obj: any, depth = 0): string[] {
                if (depth > 3) return []; // Limit recursion
                const texts: string[] = [];

                if (typeof obj === "string" && obj.trim().length > 10) {
                  // Only return strings that are substantial (not just IDs or keys)
                  texts.push(obj);
                } else if (Array.isArray(obj)) {
                  for (const item of obj) {
                    texts.push(...deepSearchForText(item, depth + 1));
                  }
                } else if (obj && typeof obj === "object") {
                  // Skip certain keys that are unlikely to contain user-facing text
                  const skipKeys = [
                    "id",
                    "timestamp",
                    "type",
                    "status",
                    "error",
                    "metadata",
                  ];
                  for (const key in obj) {
                    if (!skipKeys.includes(key.toLowerCase())) {
                      texts.push(...deepSearchForText(obj[key], depth + 1));
                    }
                  }
                }
                return texts;
              }

              // Only use deep search if we haven't found anything yet
              const deepTexts = deepSearchForText(event);
              if (deepTexts.length > 0) {
                // Filter out very short strings and join
                const meaningful = deepTexts
                  .filter((t) => t.trim().length > 5)
                  .join(" ");
                if (meaningful.length > 0) return meaningful;
              }

              return null;
            }

            let accumulatedText = "";
            let lastSentLength = 0;
            let eventCount = 0;

            for await (const event of eachValueFrom(event$)) {
              eventCount++;

              // Log first few events for debugging
              if (eventCount <= 5) {
                console.log(
                  `Event ${eventCount}:`,
                  JSON.stringify(event, null, 2).substring(0, 500)
                );
              }

              const text = extractText(event);

              // Only process events that contain actual text content
              if (text && text.trim().length > 0) {
                // Simple logic: if new text is longer and contains our current text, it's a full update
                // Otherwise, if it's new content, append it
                if (
                  accumulatedText.length > 0 &&
                  text.length > accumulatedText.length &&
                  text.includes(accumulatedText)
                ) {
                  // This is a full response that includes our accumulated text - use it
                  accumulatedText = text;
                } else if (!accumulatedText.includes(text)) {
                  // This is new text we don't have yet - append it
                  accumulatedText += text;
                }

                // Send update if we have new content
                if (accumulatedText.length > lastSentLength) {
                  const textData = JSON.stringify({
                    type: "text",
                    content: accumulatedText,
                  });
                  controller.enqueue(encoder.encode(`data: ${textData}\n\n`));
                  lastSentLength = accumulatedText.length;
                }
              }
            }

            // Log final accumulated text for debugging
            console.log(
              `Final accumulated text length: ${accumulatedText.length}`
            );
            if (accumulatedText.length > 0) {
              console.log(
                `Final text preview: ${accumulatedText.substring(0, 200)}...`
              );
            }

            // Always send final accumulated text (even if empty, to ensure frontend gets completion)
            const finalData = JSON.stringify({
              type: "text",
              content: accumulatedText,
              done: true,
            });
            controller.enqueue(encoder.encode(`data: ${finalData}\n\n`));

            controller.enqueue(
              encoder.encode(`data: ${JSON.stringify({ type: "done" })}\n\n`)
            );
            controller.close();
          } catch (error) {
            const errorData = JSON.stringify({
              type: "error",
              error: error.message,
            });
            controller.enqueue(encoder.encode(`data: ${errorData}\n\n`));
            controller.close();
          }
        },
      });

      return new Response(stream, {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        },
      });
    } catch (error) {
      return new Response(JSON.stringify({ error: error.message }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      });
    }
  }

  // 404 for other routes
  return new Response("Not Found", { status: 404 });
});

console.log(`🚀 Server running at http://localhost:${port}`);
await server.finished;
