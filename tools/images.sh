node_image=$(sed -n 's/^FROM \(node:[^ ]*\).*/\1/p' apps/keymaker/Dockerfile | head -1)
node_version=$(echo "$node_image" | sed -n 's/^node:\([0-9][0-9.]*\).*/\1/p')
postgres_image=$(docker compose config --images | grep '^postgres:')
if [ -z "$node_version" ] || [ -z "$postgres_image" ]; then
  echo "could not read a versioned node image from apps/keymaker/Dockerfile and the postgres image from docker-compose.yml"
  exit 1
fi
