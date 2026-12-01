$1 ~ /^(anon|file|kernel|shmem|active_file|inactive_file)$/ { printf " driver_%s_mib=%.0f", $1, $2 / 1048576 }
$1 ~ /^(low|high|max|oom|oom_kill|oom_group_kill)$/ { printf " driver_events_%s=%s", $1, $2 }
