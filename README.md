# AskApi
AI Query Tool For Other Apis

## Deploying

Deploys run in GitHub Actions only: `Deploy Demo` and `Deploy Staging` on every push to `main`, `Deploy Prod` on a
release or manual run. Each builds (`yarn build`, `yarn build-layer`) and runs `node deploy/deploy.mjs deploy --stage <Stage>`,
which updates the CloudFormation stack `ask-api-<Stage>` from `deploy/template.json` through a change set. The change set
is printed and checked first; anything other than Lambda code/config updates and the usual Lambda version, layer version
and API Gateway deployment rotation stops the job before it executes.

- Preview: run the workflow manually with `plan` checked. It creates, prints and deletes the change set; nothing changes.
- Roll back: every deploy logs `recorded release <id>`. Run the stage's workflow manually with `rollback_release` set to
  that id (add `plan` to preview it first). The last 10 releases per stage are kept.
- `node deploy/deploy.mjs package --stage Demo` builds the zips and template into `.deploy/` locally without AWS access.

## Data access

AskApi uses the ChurchApps module APIs for all data access. Neither local startup nor Lambda requires a database, database migrations or a connection string. The shared apihelper package can still install a MySQL driver transitively.
