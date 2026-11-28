# Blue-green deployment on Synology

This setup keeps the reverse proxy running while the inactive application container is rebuilt. The NAS reverse proxy must point to the stable local endpoint **NAS address, port 3000**. TLS remains terminated by Synology; Nginx only proxies HTTP on the Docker network.

## One-time migration

The first migration can cause one short interruption while the existing container releases host port 3000 and the proxy takes it over.

1. Back up the existing `community-playlist-auth-data` Docker volume before changing the deployment.
2. Keep the existing `.env` file in this directory. It remains the source of OAuth configuration.
3. Copy the updated repository files to the NAS, including `docker-compose.yml` and the `deploy/` directory.
4. Stop the old Compose application so its port 3000 mapping is released. Do not remove its data volume.
5. Start the initial blue slot and proxy:
   ```sh
   docker-compose up -d auth-blue proxy
   ```
6. Confirm `http://NAS_ADDRESS:3000/healthz` returns `{"status":"ok"}`.
7. In DSM Reverse Proxy, keep the public HTTPS hostname and certificate unchanged, and set its destination to the NAS address on port **3000**.

The named data volume is deliberately retained as `community-playlist-auth-data`. Do not run `docker-compose down -v`; that would delete authorization data.

## Normal updates

From the repository directory on the NAS:

```sh
sh deploy/update.sh
```

The script builds and starts the inactive slot, waits for its health endpoint, atomically changes the upstream file, gracefully reloads Nginx, and then stops the previous application. If the new slot fails its health check or Nginx validation, the current slot continues serving traffic and the script exits without switching.

Run the script again for the next update; it alternates blue and green automatically. Set `COMPOSE=docker-compose` or `HEALTH_TIMEOUT_SECONDS=180` if your NAS needs a longer health-check window.

## Rollback

The previous slot is stopped but its image is retained. To switch back, edit `deploy/active-upstream.conf` to point to the previous slot, then run:

```sh
docker-compose up -d auth-blue   # or auth-green, whichever is the previous slot
docker-compose exec -T proxy nginx -t
docker-compose exec -T proxy nginx -s reload
```

Only stop the currently active slot after confirming the rollback is serving correctly.

## Runtime behavior and limits

- The stable Nginx proxy and its host port remain running during normal application updates.
- The app exposes `/healthz` for readiness checks.
- Signup/OAuth sessions are saved in the existing encrypted authorization vault, so a replacement container can restore sessions across restarts.
- The old container receives SIGTERM only after the proxy reload; the Node server stops accepting new connections and lets in-flight requests finish.
- The two application slots share the existing data volume. The update script sends public traffic to only one slot at a time. Do not manually expose both application containers or run two update scripts concurrently.
- This is zero-downtime for the domain's HTTP entry point during normal updates, but it cannot make external OAuth providers or clients immune to their own network failures. The one-time proxy migration is the only planned interruption.
