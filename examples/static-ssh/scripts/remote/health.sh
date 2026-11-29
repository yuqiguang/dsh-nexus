set -eu
test -s dist/index.html
curl -fsS "${NEXUS_HEALTH_URL:?}" | cmp - dist/index.html
printf 'HTTP response matches this application version\n'
