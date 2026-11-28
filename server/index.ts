import type { IncomingMessage, ServerResponse } from "node:http";
import { Server } from "@colyseus/core";
import { WebSocketTransport } from "@colyseus/ws-transport";
import { loadCatalog } from "../src/model/catalog.ts";
import { admin } from "./supabase.ts";
import { BattleRoom } from "./BattleRoom.ts";
import { signup, signupOptions } from "./signup.ts";

await loadCatalog(admin); // classes/cards from the catalog tables, same as the browser

const server = new Server({
  transport: new WebSocketTransport(),
  // Plain HTTP routes next to the game rooms.
  express: (app) => {
    app.options("/auth/signup", signupOptions);
    app.post("/auth/signup", (req: IncomingMessage, res: ServerResponse) => void signup(req, res));
  },
});
server.define("battle", BattleRoom);

const port = Number(process.env.PORT ?? 2567); // Railway sets PORT
await server.listen(port);
console.log(`Colyseus listening on :${port}`);
