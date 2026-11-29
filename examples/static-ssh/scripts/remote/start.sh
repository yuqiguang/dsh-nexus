set -eu
nexus_example_root=${NEXUS_REMOTE_ROOT:?}
test -s dist/index.html
mkdir -p "$nexus_example_root/public"
cp dist/index.html "$nexus_example_root/public/index.html"
printf 'Static site files activated\n'
