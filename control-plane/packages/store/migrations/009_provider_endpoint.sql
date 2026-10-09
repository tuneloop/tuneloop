-- A provider reached at the customer's own resource, and the names that
-- resource gives its models.
--
-- `endpoint` is the resource's origin -- `https://<name>.services.ai.azure.com`
-- for Azure AI Foundry -- on a type whose catalog entry says it takes one. The
-- gateway's compiler checks it against the type's host allowlist at publish;
-- null on every other type, the way `region` is null off Bedrock.
alter table org_providers add column if not exists endpoint text;

-- What this account calls a catalog model, on a type that lets the customer
-- name it: an Azure deployment is named by whoever created it. Null means the
-- catalog's own upstream id, which is every row written before this column.
alter table org_provider_models add column if not exists upstream_id text;
