postgres_image=$(docker compose config --images | grep '^postgres:')
node_image=$(sed -n 's/^FROM \(node:[^ ]*\).*/\1/p' apps/keymaker/Dockerfile | head -1)
run="keymaker-$lab-$(date +%s)-$$"
admin_url="postgresql://keymaker:keymaker@$run-postgres:5432/postgres"
lab_containers=''
lab_images=''
lab_tree=''
cleanup() {
  trap '' INT TERM HUP
  docker rm -f $lab_containers "$run-postgres" > /dev/null 2>&1 || true
  docker network rm "$run" > /dev/null 2>&1 || true
  docker volume rm "$run" > /dev/null 2>&1 || true
  [ -z "$lab_images" ] || docker image rm $lab_images > /dev/null 2>&1 || true
  [ -z "$lab_tree" ] || { cd / && rm -rf "$lab_tree"; }
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
docker network create --label "keymaker-$lab" "$run" > /dev/null
docker run -d --rm --label "keymaker-$lab" --name "$run-postgres" --network "$run" --tmpfs /var/lib/postgresql \
  -e POSTGRES_USER=keymaker -e POSTGRES_PASSWORD=keymaker "$postgres_image" > /dev/null
tries=0
until docker exec "$run-postgres" pg_isready -h 127.0.0.1 -U keymaker > /dev/null 2>&1; do
  tries=$((tries + 1))
  [ "$tries" -lt 60 ] || { echo 'postgres did not start'; exit 1; }
  sleep 1
done
