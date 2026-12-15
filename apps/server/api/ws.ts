import { createConfiguredServer } from "../src/bootstrap.js";

const { httpServer } = createConfiguredServer("/api/ws");

export default httpServer;
