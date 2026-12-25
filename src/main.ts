import { serve } from "@hono/node-server";
import { creerApp } from "./app.ts";
import { lireConfig, type Config } from "./commun/config.ts";
import { journal } from "./commun/file.ts";

let config: Config;
try {
  // En développement : « main.ts commandes 3001 ». En production : variables APP et PORT.
  const [APP, PORT] = process.argv.slice(2);
  config = lireConfig({ ...process.env, ...(APP ? { APP } : {}), ...(PORT ? { PORT } : {}) });
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}
const { db, travailleur, serveur } = await creerApp(config, { dossier: `./data/${config.APP}` });
const http = serve({ fetch: serveur.fetch, port: config.PORT }, (i) => journal("info", "démarré", { app: config.APP, port: i.port }));
travailleur.demarrer();

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, async () => {
    http.close();
    await travailleur.arreter();
    await db.close();
    process.exit(0);
  });
}
