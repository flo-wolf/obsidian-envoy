Connecting a phone or tablet to a large vault no longer runs out of memory:
- Envoy downloads only the files the device doesn't have yet, instead of the whole repository at once. Small vaults still download in one go.
- The notice shows how many files are done. If connecting is interrupted, connect again and it continues where it stopped.
- When GitLab asks to slow down, Envoy waits up to 90 seconds and carries on. On GitLab's free plan (100 requests a minute), setting up an empty phone with thousands of files can take a while.
