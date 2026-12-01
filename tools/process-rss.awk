NR > 1 {
  label = $3
  if (label ~ /(^|\/)node$/) {
    script = ""
    firstPastFlags = ""
    for (field = 4; field <= NF && script == ""; field++) {
      if ($field == "--require" || $field == "-r") field++
      else if ($field ~ /\.(js|mjs|cjs)$/) script = $field
      else if (firstPastFlags == "" && $field !~ /^-/) firstPastFlags = $field
    }
    if (script != "") label = script
    else if (firstPastFlags != "") label = firstPastFlags
  }
  sub(/.*\//, "", label)
  gsub(/[^A-Za-z0-9.-]+/, "_", label)
  gsub(/^_+|_+$/, "", label)
  printf " process_%s_%s_rss_mib=%.0f", $1, label, $2 / 1024
}
