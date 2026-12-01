NR > 1 {
  label = $3
  if (label ~ /(^|\/)node$/) {
    for (field = 4; field <= NF; field++) {
      if ($field ~ /^(--require|-r|--conditions|-C|--import|--loader|--experimental-loader)$/) field++
      else if ($field !~ /^-/) { label = $field; break }
    }
  }
  sub(/.*\//, "", label)
  gsub(/[^A-Za-z0-9.-]+/, "_", label)
  gsub(/^_+|_+$/, "", label)
  printf " process_%s_%s_rss_mib=%.0f", $1, label, $2 / 1024
}
