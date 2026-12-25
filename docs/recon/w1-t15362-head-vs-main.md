# HEAD vs origin/main rebase measurement

Measured after `git fetch origin main`.

head-sha: 7bd653c5be92e3ae9903cf0412512bf37c76336e
main-sha: 7bd653c5be92e3ae9903cf0412512bf37c76336e
merge-base: 7bd653c5be92e3ae9903cf0412512bf37c76336e
ahead/behind: 0 ahead, 0 behind
rebase-needed: no - origin/main is not ahead of HEAD (0 behind), so there is nothing to rebase; stale-base handling is owned by W1-T106 (CONFLICTED disposition) and W1-T60 (runner sync from origin/main), and no rebase or sync task is filed.
