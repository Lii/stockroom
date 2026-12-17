import { createApp } from "./server";
import { Store } from "./store";

const port = Number(process.env.PORT ?? 7171);
const store = new Store(process.env.STOCKROOM_DB ?? "stockroom.db");
createApp(store, { apiKey: process.env.STOCKROOM_API_KEY }).listen(port, () => {
  console.log(`stockroom listening on http://localhost:${port}`);
  if (!process.env.STOCKROOM_API_KEY) console.log("no STOCKROOM_API_KEY set: the API is open to anyone who can reach it");
});
