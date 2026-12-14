# Partitioned exact selection — research reference

This module is a pure, offline ranking reference. It is not a distributed database, authorization system, deployed swarm service, or a new live membership policy.

## Exact reduction

For the common current policy and evaluation time, partition the full candidate set into disjoint, complete shards. Each shard computes the same eligibility gate and score as the centralized reference, counts all eligible agents, and returns its best H eligible agents ordered by descending score and ascending agent ID. H is the policy's fixed capacity or its maximum elastic capacity (6 for fixed Wilson, 24 for elastic Wilson). The coordinator sums eligible counts, determines the actual global capacity, then takes the globally best candidates from the union of shard summaries.

If an eligible agent is not in its shard's best H, there are at least H distinct eligible agents in that shard that precede it in the same total order. Those agents also precede it globally. It cannot be in the global first K when K <= H. Therefore all global members occur in the union. Ranking that union with the identical tie-break order returns exactly the centralized members. This requires the full candidate partition to be complete and disjoint, the score/policy/time and evidence snapshot consistent, and no hidden ineligible/unauthorized records. Empty shards still return summaries.

Per-shard selection uses a bounded heap, with O(n log H) ranking work and O(H) top-candidate storage, plus local identity validation storage O(n). The coordinator receives at most H times the shard count candidate records and one metadata record per shard. The current proof concerns membership, not every detailed rank row or permission decisions; a real implementation must bind the snapshot, partition, and policy to authoritative records.

Local tests compare all three registered policies on 256 random partitions, exact ties, empty partitions and incomplete/inconsistent summaries. A local one-process experiment on 1,000, 10,000 and 100,000 generated evidence records with 10 or 100 shards found exact equality with the full reference for fixed and elastic Wilson. See results.json. For 100,000 candidates and 100 shards, fixed Wilson uses 600 candidate and 100 metadata records versus 100,000 unfiltered centralized inputs (52,375 eligible in this fixture); elastic uses 2,400 candidate and 100 metadata records. These are record counts, not measured wire bytes. Both algorithms were run serially in one process. No real cluster, LLM population or distributed fault tolerance was tested.

Run from repository root:

    PYTHONPATH=. python -m unittest discover -s research/swarm -v
    PYTHONPATH=. python research/swarm/compare.py

A distributed service must enforce uniqueness across *all* partitions at the storage layer; summary validation cannot detect identities duplicated outside top lists. Missing/old/mismatched partition summaries must not be treated as permission grants. Keep the existing live selector until the target host's transactional and snapshot semantics are validated.
