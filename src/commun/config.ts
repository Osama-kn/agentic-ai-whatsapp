import { z } from "zod";

const vide = (v: unknown) => (v === "" ? undefined : v);
const texte = z.preprocess(vide, z.string().optional());

const schema = z
  .object({
    APP: z.enum(["commandes", "ordonnances"]),
    PORT: z.coerce.number().int().default(8080),
    /** Absente : PostgreSQL embarqué (PGlite) dans ./data, pour un essai sans installation. */
    DATABASE_URL: texte,
    ADMIN_PASSWORD: z.string().min(12, "12 caractères minimum"),
    WHATSAPP_TOKEN: z.string().min(1),
    WHATSAPP_APP_SECRET: z.string().min(1),
    WHATSAPP_VERIFY_TOKEN: z.string().min(1),
    /** Compte WhatsApp Business : sert à retrouver l'identifiant technique d'un numéro. */
    WHATSAPP_WABA_ID: z.string().min(1),
    /** Valeur initiale seulement ; se modifie ensuite dans /admin. */
    WHATSAPP_PHONE_NUMBER_ID: texte,
    GRAPH_URL: z.string().default("https://graph.facebook.com/v26.0"),
    /** gemini : langage libre et notes vocales. regles : vocabulaire limité, hors ligne. */
    AGENT: z.enum(["gemini", "regles"]).default("gemini"),
    GEMINI_MODEL: z.string().default("gemini-3.5-flash-lite"),
    GEMINI_API_KEY: texte,
    /** Présent : Gemini passe par Vertex AI avec l'identité du service, sans clé. */
    GOOGLE_CLOUD_PROJECT: texte,
    GOOGLE_CLOUD_LOCATION: z.string().default("global"),
  })
  .superRefine((c, ctx) => {
    if (c.APP === "commandes" && c.AGENT === "gemini" && !c.GEMINI_API_KEY && !c.GOOGLE_CLOUD_PROJECT) {
      ctx.addIssue({ code: "custom", message: "AGENT=gemini demande GEMINI_API_KEY ou GOOGLE_CLOUD_PROJECT" });
    }
  });

export type Config = z.infer<typeof schema>;

export function lireConfig(env: NodeJS.ProcessEnv): Config {
  const r = schema.safeParse(env);
  if (r.success) return r.data;
  const details = r.error.issues.map((i) => `  - ${i.path.join(".") || "config"} : ${i.message}`).join("\n");
  throw new Error(`Configuration invalide (voir .env.example) :\n${details}`);
}
