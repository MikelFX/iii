# Napojení na Supabase (společná databáze pro kancl a sklad)

1. **Projekt** – na https://supabase.com založ projekt (region Frankfurt). Z *Project Settings → API* si opiš **Project URL** a **anon public key**.
2. **Databáze** – *SQL Editor → New query*, vlož obsah `schema.sql` a spusť (Run).
3. **Uživatelé** – *Authentication → Users → Add user* založ účty (e-mail + heslo) pro kancl a skladníky. V *Authentication → Providers → Email* vypni „Confirm email“, ať nemusí potvrzovat.
4. **Aplikace** – v appce *Nastavení → Společná databáze (Supabase)* zadej URL a anon key, ulož, přihlas se.
5. **AI rozpoznání objednávek** (volitelné) – potřebuje klíč k Claude API (https://platform.claude.com):
   - nainstaluj Supabase CLI, `supabase login`, `supabase link --project-ref <ref>`
   - `supabase secrets set ANTHROPIC_API_KEY=sk-ant-...`
   - `supabase functions deploy parse-order`
   Bez toho appka použije jednoduché rozpoznání podle názvů přímo v zařízení (bez AI, bez fotky).

Zálohy: v Nastavení jde kdykoliv stáhnout JSON; při přechodu z lokálního režimu na Supabase appka nabídne nahrání stávajících dat.

## Role a účty (od verze 0.15.0)

1. *SQL Editor → New query* → vlož obsah `roles.sql`, na řádku označeném `>>>` napiš svůj přihlašovací e-mail → *Run*. Dole se vypíše seznam účtů a rolí – u tvého musí být `admin`.
2. *Authentication → Sign In / Providers*: zapnuté **Allow new users to sign up** a vypnuté **Confirm email** (jinak nepůjde zakládat účty z aplikace).
3. V aplikaci *Nastavení → Uživatelé a role* (vidí jen Admin): zakládej účty a přiděluj role Sklad / Kancelář.

Účet, který si někdo založí sám mimo aplikaci, má roli „bez role“ a nevidí žádná data. Po případném novém spuštění `schema.sql` je potřeba spustit znovu i `roles.sql`.
