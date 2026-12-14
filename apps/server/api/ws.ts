import { createConfiguredServer } from "../src/bootstrap.js";

// Vercel owns the listener and WebSocket upgrade lifecycle. Export the HTTP
// server with its attached ws server; do not call listen() in this function.
const { httpServer } = createConfiguredServer("/api/ws");

export default httpServer;
