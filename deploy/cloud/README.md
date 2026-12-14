# Notice Cloud demo workspace

The hosted app reads the catalog for `/demo` from a separate, active workspace.
Visitors can try Trail Notes and Pinwell. Their choices stay in their browser tab.
This workspace has no members, invitations, service grants or email enrollment.

## Add the demo to an existing owner installation

Use only after the owner has approved the target and the change. The database
must have one active workspace with a verified owner and no pending owner
enrollment. Use the existing workspace UUID for `OWNER_ID` and a new UUID
for `DEMO_ID`. The command prints a transaction for review.

```sh
node scripts/provision-cloud-demo.mjs --owner "$OWNER_ID" --demo "$DEMO_ID" > demo.sql
```

After verifying the database selection, apply the file as the installation
administrator with `psql -X -v ON_ERROR_STOP=1 -f demo.sql`. It fails if either
the address or ID has been claimed. A second run refuses to replace anything.

Set `demoWorkspaceId` to that new UUID in the hosted configuration. Keep
the existing list of private workspaces unchanged. Activating a live
configuration and testing it require approval for those steps.
