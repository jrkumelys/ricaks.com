// Loads the graph once, then answers route requests off the main thread.
import { Router, handleRequest } from "./router.js";

let router = null;
const ready = fetch("data/sf.json")
  .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
  .then((data) => {
    router = new Router(data);
    postMessage({ type: "ready", built: data.meta.built });
  })
  .catch((err) => postMessage({ type: "error", message: `Couldn't load the street data (${err.message}). Check your connection, then reload.` }));

onmessage = async (e) => {
  await ready;
  if (router) postMessage(handleRequest(router, e.data));
};
