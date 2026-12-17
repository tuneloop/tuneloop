-- A private base image on Modal (docs/internal/session-analytics.md, E5): the name of a
-- Secret the organization keeps in its own Modal workspace, holding the
-- registry's credentials. The mining service pulls the image with it
-- (`Image.from_registry`), and the Secret's keys say which kind of registry
-- it is for. Only a name: the credentials never leave Modal.
--
-- Gateway ledger, as 033 is: the control plane writes it from the Benchmarks
-- tab, the mining service reads it.
alter table org_sandbox add column if not exists modal_registry_secret text;
alter table org_sandbox drop constraint if exists org_sandbox_modal_registry_secret_check;
alter table org_sandbox add constraint org_sandbox_modal_registry_secret_check
    check (modal_registry_secret is null or provider = 'modal');
