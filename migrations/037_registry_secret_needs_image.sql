-- A registry secret pulls an organization's own private base image, and
-- nothing else (docs/internal/session-analytics.md, E5). The deployment's image is
-- public (`ghcr.io/tuneloop/sandbox`), so a secret beside no image of the
-- organization's own pulls nothing: 036 allowed one only while that image was
-- private, and pulling it meant holding the deployment's credentials. Such a
-- secret is forgotten here, and none can be kept again.
update org_sandbox set modal_registry_secret = null where base_image is null;
alter table org_sandbox drop constraint if exists org_sandbox_registry_secret_needs_image;
alter table org_sandbox add constraint org_sandbox_registry_secret_needs_image
    check (modal_registry_secret is null or base_image is not null);
