# Maze Battle Online

Cloudflare Workers + Durable Objects multiplayer maze battle project.

## Checks

`npm install` then `npm run check`.

## Deployment

GitHub Actions runs checks for pull requests and deploys from `main` after a successful push. Configure repository Actions secrets:

- `CLOUDFLARE_API_TOKEN`
- `CLOUDFLARE_ACCOUNT_ID`

Never commit credentials or paste tokens into chat.
