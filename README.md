# Bakery Order Book

The bakery's orders, tasks, checklists, schedule, recipes and inventory, as its own website
that staff sign in to and can install on their phones like an app.

It started as a claude.ai artifact. `index.html` is the same page. A small connector
(`app-backend.js`) saves everything to Supabase instead of claude.ai.

## Using it

- **Install on iPhone:** open the site in Safari → Share → **Add to Home Screen**.
- **Install on Android:** open the site in Chrome → ⋮ menu → **Install app**.
- **Add a staff member:** Supabase dashboard → **Authentication → Users → Invite user**. They get an
  email, choose a password, and enter their name the first time they open the app. Nobody can
  sign themselves up.
- **Remove someone:** same page, open the user and choose **Delete user**.
- **Forgot password:** use "Forgot your password?" on the sign-in screen.

## What's where

| File | What it does |
|---|---|
| `index.html` | The app (the claude.ai page, unchanged apart from three script tags in its head) |
| `app-backend.js` | Sign-in screen, plus the connector that saves to Supabase |
| `config.js` | The Supabase project address and public key (safe to publish) |
| `sw.js` | Shows photos and keeps the app on the phone for quick opening |
| `supabase/schema.sql` | Database tables and security rules |
| `supabase/functions/ask-claude` | Reads receipts, recipe cards and order photos with Claude |
| `tools/setup_supabase.py` | One-time database setup and data import |
| `tools/test.js` | Browser test against a stand-in backend |

## Photo reading

Receipt and recipe-card scanning uses your own Claude API key. Create one at
console.anthropic.com, then add it in Supabase under **Edge Functions → Secrets** with the
name `ANTHROPIC_API_KEY`. Until then, the app shows that scanning is turned off and everything else works.

## Privacy

Orders, customer details and photos live only in Supabase, behind sign-in. This repository
holds code only. The `export/` folder with the copied data is never committed.

## Changing the app

Ask Claude something like: "update my bakery app in the bakery-order-book repo to …".
To test locally: `python3 tools/test_server.py 8765`, then `node tools/test.js`.
