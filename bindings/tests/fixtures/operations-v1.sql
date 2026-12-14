PRAGMA foreign_keys=OFF;
BEGIN;
CREATE TABLE ext_wallet_storage(id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, parameters BLOB NOT NULL, genesis BLOB NOT NULL CHECK(length(genesis)=32));
CREATE TABLE schemer_migrations(id blob PRIMARY KEY);
CREATE TABLE blocks (
                height INTEGER PRIMARY KEY,
                hash BLOB NOT NULL,
                time INTEGER NOT NULL,
                sapling_tree BLOB NOT NULL
            , sapling_commitment_tree_size INTEGER, orchard_commitment_tree_size INTEGER, sapling_output_count INTEGER, orchard_action_count INTEGER, ironwood_commitment_tree_size INTEGER, ironwood_action_count INTEGER);
CREATE TABLE sapling_tree_shards (
                shard_index INTEGER PRIMARY KEY,
                subtree_end_height INTEGER,
                root_hash BLOB,
                shard_data BLOB,
                contains_marked INTEGER,
                CONSTRAINT root_unique UNIQUE (root_hash)
            );
CREATE TABLE sapling_tree_cap (
                -- cap_id exists only to be able to take advantage of `ON CONFLICT`
                -- upsert functionality; the table will only ever contain one row
                cap_id INTEGER PRIMARY KEY,
                cap_data BLOB NOT NULL
            );
CREATE TABLE sapling_tree_checkpoints (
                checkpoint_id INTEGER PRIMARY KEY,
                position INTEGER
            );
CREATE TABLE sapling_tree_checkpoint_marks_removed (
                checkpoint_id INTEGER NOT NULL,
                mark_removed_position INTEGER NOT NULL,
                FOREIGN KEY (checkpoint_id) REFERENCES sapling_tree_checkpoints(checkpoint_id)
                ON DELETE CASCADE,
                CONSTRAINT spend_position_unique UNIQUE (checkpoint_id, mark_removed_position)
            );
CREATE TABLE scan_queue (
                block_range_start INTEGER NOT NULL,
                block_range_end INTEGER NOT NULL,
                priority INTEGER NOT NULL,
                CONSTRAINT range_start_uniq UNIQUE (block_range_start),
                CONSTRAINT range_end_uniq UNIQUE (block_range_end),
                CONSTRAINT range_bounds_order CHECK (
                    block_range_start < block_range_end
                )
            );
CREATE TABLE orchard_tree_shards (
                shard_index INTEGER PRIMARY KEY,
                subtree_end_height INTEGER,
                root_hash BLOB,
                shard_data BLOB,
                contains_marked INTEGER,
                CONSTRAINT root_unique UNIQUE (root_hash)
            );
CREATE TABLE orchard_tree_cap (
                -- cap_id exists only to be able to take advantage of `ON CONFLICT`
                -- upsert functionality; the table will only ever contain one row
                cap_id INTEGER PRIMARY KEY,
                cap_data BLOB NOT NULL
            );
CREATE TABLE orchard_tree_checkpoints (
                checkpoint_id INTEGER PRIMARY KEY,
                position INTEGER
            );
CREATE TABLE orchard_tree_checkpoint_marks_removed (
                checkpoint_id INTEGER NOT NULL,
                mark_removed_position INTEGER NOT NULL,
                FOREIGN KEY (checkpoint_id) REFERENCES orchard_tree_checkpoints(checkpoint_id)
                ON DELETE CASCADE,
                CONSTRAINT spend_position_unique UNIQUE (checkpoint_id, mark_removed_position)
            );
CREATE VIEW v_orchard_shard_scan_ranges AS
                SELECT
                    shard.shard_index,
                    shard.shard_index << 16 AS start_position,
                    (shard.shard_index + 1) << 16 AS end_position_exclusive,
                    IFNULL(prev_shard.subtree_end_height, 60) AS subtree_start_height,
                    shard.subtree_end_height,
                    shard.contains_marked,
                    scan_queue.block_range_start,
                    scan_queue.block_range_end,
                    scan_queue.priority
                FROM orchard_tree_shards shard
                LEFT OUTER JOIN orchard_tree_shards prev_shard
                    ON shard.shard_index = prev_shard.shard_index + 1
                -- Join with scan ranges that overlap with the subtree's involved blocks.
                INNER JOIN scan_queue ON (
                    subtree_start_height < scan_queue.block_range_end AND
                    (
                        scan_queue.block_range_start <= shard.subtree_end_height OR
                        shard.subtree_end_height IS NULL
                    )
                );
CREATE VIEW v_orchard_shard_unscanned_ranges AS
                WITH wallet_birthday AS (SELECT MIN(birthday_height) AS height FROM accounts)
                SELECT
                    shard_index,
                    start_position,
                    end_position_exclusive,
                    subtree_start_height,
                    subtree_end_height,
                    contains_marked,
                    block_range_start,
                    block_range_end,
                    priority
                FROM v_orchard_shard_scan_ranges
                INNER JOIN wallet_birthday
                WHERE priority > 10
                AND block_range_end > wallet_birthday.height;
CREATE VIEW v_orchard_shards_scan_state AS
            SELECT
                shard_index,
                start_position,
                end_position_exclusive,
                subtree_start_height,
                subtree_end_height,
                contains_marked,
                MAX(priority) AS max_priority
            FROM v_orchard_shard_scan_ranges
            GROUP BY
                shard_index,
                start_position,
                end_position_exclusive,
                subtree_start_height,
                subtree_end_height,
                contains_marked;
CREATE VIEW v_sapling_shard_scan_ranges AS
                SELECT
                    shard.shard_index,
                    shard.shard_index << 16 AS start_position,
                    (shard.shard_index + 1) << 16 AS end_position_exclusive,
                    IFNULL(prev_shard.subtree_end_height, 20) AS subtree_start_height,
                    shard.subtree_end_height,
                    shard.contains_marked,
                    scan_queue.block_range_start,
                    scan_queue.block_range_end,
                    scan_queue.priority
                FROM sapling_tree_shards shard
                LEFT OUTER JOIN sapling_tree_shards prev_shard
                    ON shard.shard_index = prev_shard.shard_index + 1
                -- Join with scan ranges that overlap with the subtree's involved blocks.
                INNER JOIN scan_queue ON (
                    subtree_start_height < scan_queue.block_range_end AND
                    (
                        scan_queue.block_range_start <= shard.subtree_end_height OR
                        shard.subtree_end_height IS NULL
                    )
                );
CREATE VIEW v_sapling_shard_unscanned_ranges AS
                WITH wallet_birthday AS (SELECT MIN(birthday_height) AS height FROM accounts)
                SELECT
                    shard_index,
                    start_position,
                    end_position_exclusive,
                    subtree_start_height,
                    subtree_end_height,
                    contains_marked,
                    block_range_start,
                    block_range_end,
                    priority
                FROM v_sapling_shard_scan_ranges
                INNER JOIN wallet_birthday
                WHERE priority > 10
                AND block_range_end > wallet_birthday.height;
CREATE VIEW v_sapling_shards_scan_state AS
            SELECT
                shard_index,
                start_position,
                end_position_exclusive,
                subtree_start_height,
                subtree_end_height,
                contains_marked,
                MAX(priority) AS max_priority
            FROM v_sapling_shard_scan_ranges
            GROUP BY
                shard_index,
                start_position,
                end_position_exclusive,
                subtree_start_height,
                subtree_end_height,
                contains_marked;
CREATE TABLE tx_locator_map (
                block_height INTEGER NOT NULL,
                tx_index INTEGER NOT NULL,
                txid BLOB NOT NULL UNIQUE,
                PRIMARY KEY (block_height, tx_index)
            );
CREATE TABLE nullifier_map (
                spend_pool INTEGER NOT NULL,
                nf BLOB NOT NULL,
                block_height INTEGER NOT NULL,
                tx_index INTEGER NOT NULL,
                CONSTRAINT tx_locator
                    FOREIGN KEY (block_height, tx_index)
                    REFERENCES tx_locator_map(block_height, tx_index)
                    ON DELETE CASCADE
                    ON UPDATE RESTRICT,
                CONSTRAINT nf_uniq UNIQUE (spend_pool, nf)
            );
CREATE INDEX nf_map_locator_idx ON nullifier_map(block_height, tx_index);
CREATE VIEW v_address_first_use AS
            SELECT
                address_id,
                account_id,
                key_scope,
                diversifier_index_be,
                transparent_child_index,
                MIN(mined_height) AS first_use_height
            FROM v_address_uses
            GROUP BY
                address_id, account_id, key_scope,
                diversifier_index_be, transparent_child_index;
CREATE TABLE "transactions" (
                id_tx INTEGER PRIMARY KEY,
                txid BLOB NOT NULL UNIQUE,
                created TEXT,
                block INTEGER,
                mined_height INTEGER,
                tx_index INTEGER,
                expiry_height INTEGER,
                raw BLOB,
                fee INTEGER,
                target_height INTEGER,
                min_observed_height INTEGER NOT NULL,
                confirmed_unmined_at_height INTEGER, trust_status INTEGER, zip318_kind INTEGER NOT NULL DEFAULT 0,
                FOREIGN KEY (block) REFERENCES blocks(height),
                CONSTRAINT height_consistency CHECK (
                    block IS NULL OR mined_height = block
                ),
                CONSTRAINT min_observed_consistency CHECK (
                    mined_height IS NULL OR min_observed_height <= mined_height
                ),
                CONSTRAINT confirmed_unmined_consistency CHECK (
                    confirmed_unmined_at_height IS NULL OR mined_height IS NULL
                )
            );
CREATE TABLE "sapling_received_notes" (
                id INTEGER PRIMARY KEY,
                transaction_id INTEGER NOT NULL
                    REFERENCES transactions(id_tx) ON DELETE CASCADE,
                output_index INTEGER NOT NULL,
                account_id INTEGER NOT NULL
                    REFERENCES accounts(id) ON DELETE CASCADE,
                diversifier BLOB NOT NULL,
                value INTEGER NOT NULL,
                rcm BLOB NOT NULL,
                nf BLOB UNIQUE,
                is_change INTEGER NOT NULL,
                memo BLOB,
                commitment_tree_position INTEGER,
                recipient_key_scope INTEGER,
                address_id INTEGER
                    REFERENCES addresses(id) ON DELETE CASCADE, witness_stabilized INTEGER NOT NULL DEFAULT 0, lock_expiry_height INTEGER, lock_owner BLOB,
                UNIQUE (transaction_id, output_index)
            );
CREATE INDEX idx_sapling_received_notes_account ON sapling_received_notes (account_id ASC);
CREATE INDEX idx_sapling_received_notes_address ON sapling_received_notes (address_id ASC);
CREATE INDEX idx_sapling_received_notes_tx ON sapling_received_notes (transaction_id ASC);
CREATE TABLE "sapling_received_note_spends" (
                sapling_received_note_id INTEGER NOT NULL
                    REFERENCES sapling_received_notes(id) ON DELETE CASCADE,
                transaction_id INTEGER NOT NULL
                    REFERENCES transactions(id_tx) ON DELETE CASCADE,
                UNIQUE (sapling_received_note_id, transaction_id)
            );
CREATE INDEX idx_sapling_received_note_spends_note_id ON sapling_received_note_spends (sapling_received_note_id ASC);
CREATE INDEX idx_sapling_received_note_spends_transaction_id ON sapling_received_note_spends (transaction_id ASC);
CREATE TABLE "orchard_received_notes" (
                id INTEGER PRIMARY KEY,
                transaction_id INTEGER NOT NULL
                    REFERENCES transactions(id_tx) ON DELETE CASCADE,
                action_index INTEGER NOT NULL,
                account_id INTEGER NOT NULL
                    REFERENCES accounts(id) ON DELETE CASCADE,
                diversifier BLOB NOT NULL,
                value INTEGER NOT NULL,
                rho BLOB NOT NULL,
                rseed BLOB NOT NULL,
                nf BLOB UNIQUE,
                is_change INTEGER NOT NULL,
                memo BLOB,
                commitment_tree_position INTEGER,
                recipient_key_scope INTEGER,
                address_id INTEGER
                    REFERENCES addresses(id) ON DELETE CASCADE, witness_stabilized INTEGER NOT NULL DEFAULT 0, note_version INTEGER NOT NULL DEFAULT 2, lock_expiry_height INTEGER, lock_owner BLOB,
                UNIQUE (transaction_id, action_index)
            );
CREATE INDEX idx_orchard_received_notes_account ON orchard_received_notes (account_id ASC);
CREATE INDEX idx_orchard_received_notes_address ON orchard_received_notes (address_id ASC);
CREATE INDEX idx_orchard_received_notes_tx ON orchard_received_notes (transaction_id ASC);
CREATE TABLE "orchard_received_note_spends" (
                orchard_received_note_id INTEGER NOT NULL
                    REFERENCES orchard_received_notes(id) ON DELETE CASCADE,
                transaction_id INTEGER NOT NULL
                    REFERENCES transactions(id_tx) ON DELETE CASCADE,
                UNIQUE (orchard_received_note_id, transaction_id)
            );
CREATE INDEX idx_orchard_received_note_spends_note_id ON orchard_received_note_spends (orchard_received_note_id ASC);
CREATE INDEX idx_orchard_received_note_spends_transaction_id ON orchard_received_note_spends (transaction_id ASC);
CREATE TABLE "transparent_received_outputs" (
                id INTEGER PRIMARY KEY,
                transaction_id INTEGER NOT NULL
                    REFERENCES transactions(id_tx) ON DELETE CASCADE,
                output_index INTEGER NOT NULL,
                account_id INTEGER NOT NULL
                    REFERENCES accounts(id) ON DELETE CASCADE,
                address TEXT NOT NULL,
                script BLOB NOT NULL,
                value_zat INTEGER NOT NULL,
                max_observed_unspent_height INTEGER,
                address_id INTEGER NOT NULL
                    REFERENCES addresses(id) ON DELETE CASCADE, lock_expiry_height INTEGER, lock_owner BLOB,
                UNIQUE (transaction_id, output_index)
            );
CREATE INDEX idx_transparent_received_outputs_account ON transparent_received_outputs (account_id);
CREATE INDEX idx_transparent_received_outputs_address ON transparent_received_outputs (address_id);
CREATE INDEX idx_transparent_received_outputs_tx ON transparent_received_outputs (transaction_id);
CREATE TABLE "transparent_received_output_spends" (
                transparent_received_output_id INTEGER NOT NULL
                    REFERENCES transparent_received_outputs(id) ON DELETE CASCADE,
                transaction_id INTEGER NOT NULL
                    REFERENCES transactions(id_tx) ON DELETE CASCADE,
                UNIQUE (transparent_received_output_id, transaction_id)
            );
CREATE INDEX idx_transparent_received_output_spends_output_id ON transparent_received_output_spends (transparent_received_output_id ASC);
CREATE INDEX idx_transparent_received_output_spends_transaction_id ON transparent_received_output_spends (transaction_id ASC);
CREATE TABLE "transparent_spend_map" (
                spending_transaction_id INTEGER NOT NULL
                    REFERENCES transactions(id_tx) ON DELETE CASCADE,
                prevout_txid BLOB NOT NULL,
                prevout_output_index INTEGER NOT NULL,
                -- NOTE: We can't create a unique constraint on just (prevout_txid, prevout_output_index)
                -- because the same output may be attempted to be spent in multiple transactions, even
                -- though only one will ever be mined.
                UNIQUE (spending_transaction_id, prevout_txid, prevout_output_index)
            );
CREATE INDEX idx_transparent_spend_map_transaction_id ON transparent_spend_map (spending_transaction_id ASC);
CREATE TABLE "sent_notes" (
                id INTEGER PRIMARY KEY,
                transaction_id INTEGER NOT NULL
                    REFERENCES transactions(id_tx) ON DELETE CASCADE,
                output_pool INTEGER NOT NULL,
                output_index INTEGER NOT NULL,
                from_account_id INTEGER NOT NULL
                    REFERENCES accounts(id) ON DELETE CASCADE,
                to_address TEXT,
                to_account_id INTEGER
                    REFERENCES accounts(id) ON DELETE SET NULL,
                value INTEGER NOT NULL,
                memo BLOB,
                UNIQUE (transaction_id, output_pool, output_index)
            );
CREATE INDEX idx_sent_notes_from_account ON sent_notes (from_account_id);
CREATE INDEX idx_sent_notes_to_account ON sent_notes (to_account_id);
CREATE INDEX idx_sent_notes_transaction_id ON sent_notes (transaction_id);
CREATE TABLE "transparent_spend_search_queue" (
                address TEXT NOT NULL,
                transaction_id INTEGER NOT NULL
                    REFERENCES transactions(id_tx) ON DELETE CASCADE,
                output_index INTEGER NOT NULL,
                UNIQUE (transaction_id, output_index)
            );
CREATE INDEX idx_tssq_transaction_id ON transparent_spend_search_queue (transaction_id);
CREATE TABLE ironwood_tree_shards (
                shard_index INTEGER PRIMARY KEY,
                subtree_end_height INTEGER,
                root_hash BLOB,
                shard_data BLOB,
                contains_marked INTEGER,
                CONSTRAINT root_unique UNIQUE (root_hash)
            );
CREATE TABLE ironwood_tree_cap (
                -- cap_id exists only to be able to take advantage of `ON CONFLICT`
                -- upsert functionality; the table will only ever contain one row
                cap_id INTEGER PRIMARY KEY,
                cap_data BLOB NOT NULL
            );
CREATE TABLE ironwood_tree_checkpoints (
                checkpoint_id INTEGER PRIMARY KEY,
                position INTEGER
            );
CREATE TABLE ironwood_tree_checkpoint_marks_removed (
                checkpoint_id INTEGER NOT NULL,
                mark_removed_position INTEGER NOT NULL,
                FOREIGN KEY (checkpoint_id) REFERENCES ironwood_tree_checkpoints(checkpoint_id)
                ON DELETE CASCADE,
                CONSTRAINT spend_position_unique UNIQUE (checkpoint_id, mark_removed_position)
            );
CREATE TABLE ironwood_tree_retained_checkpoints (
                checkpoint_id INTEGER PRIMARY KEY
            );
CREATE VIEW v_ironwood_shard_scan_ranges AS
                SELECT
                    shard.shard_index,
                    shard.shard_index << 16 AS start_position,
                    (shard.shard_index + 1) << 16 AS end_position_exclusive,
                    IFNULL(prev_shard.subtree_end_height, 100) AS subtree_start_height,
                    shard.subtree_end_height,
                    shard.contains_marked,
                    scan_queue.block_range_start,
                    scan_queue.block_range_end,
                    scan_queue.priority
                FROM ironwood_tree_shards shard
                LEFT OUTER JOIN ironwood_tree_shards prev_shard
                    ON shard.shard_index = prev_shard.shard_index + 1
                -- Join with scan ranges that overlap with the subtree's involved blocks.
                INNER JOIN scan_queue ON (
                    subtree_start_height < scan_queue.block_range_end AND
                    (
                        scan_queue.block_range_start <= shard.subtree_end_height OR
                        shard.subtree_end_height IS NULL
                    )
                );
CREATE VIEW v_ironwood_shard_unscanned_ranges AS
                WITH wallet_birthday AS (SELECT MIN(birthday_height) AS height FROM accounts)
                SELECT
                    shard_index,
                    start_position,
                    end_position_exclusive,
                    subtree_start_height,
                    subtree_end_height,
                    contains_marked,
                    block_range_start,
                    block_range_end,
                    priority
                FROM v_ironwood_shard_scan_ranges
                INNER JOIN wallet_birthday
                WHERE priority > 10
                AND block_range_end > wallet_birthday.height;
CREATE VIEW v_ironwood_shards_scan_state AS
            SELECT
                shard_index,
                start_position,
                end_position_exclusive,
                subtree_start_height,
                subtree_end_height,
                contains_marked,
                MAX(priority) AS max_priority
            FROM v_ironwood_shard_scan_ranges
            GROUP BY
                shard_index,
                start_position,
                end_position_exclusive,
                subtree_start_height,
                subtree_end_height,
                contains_marked;
CREATE INDEX idx_sapling_received_notes_witness_stabilized
                 ON sapling_received_notes (witness_stabilized);
CREATE INDEX idx_orchard_received_notes_witness_stabilized
                 ON orchard_received_notes (witness_stabilized);
CREATE TABLE ironwood_received_notes (
                id INTEGER PRIMARY KEY,
                transaction_id INTEGER NOT NULL
                    REFERENCES transactions(id_tx) ON DELETE CASCADE,
                action_index INTEGER NOT NULL,
                account_id INTEGER NOT NULL
                    REFERENCES accounts(id) ON DELETE CASCADE,
                diversifier BLOB NOT NULL,
                value INTEGER NOT NULL,
                rho BLOB NOT NULL,
                rseed BLOB NOT NULL,
                nf BLOB UNIQUE,
                is_change INTEGER NOT NULL,
                memo BLOB,
                commitment_tree_position INTEGER,
                recipient_key_scope INTEGER,
                address_id INTEGER
                    REFERENCES addresses(id) ON DELETE CASCADE,
                witness_stabilized INTEGER NOT NULL DEFAULT 0,
                note_version INTEGER NOT NULL, lock_expiry_height INTEGER, lock_owner BLOB, ephemeral_key BLOB, compact_ciphertext BLOB
                CHECK ((ephemeral_key IS NULL AND compact_ciphertext IS NULL) OR
                       (ephemeral_key IS NOT NULL AND compact_ciphertext IS NOT NULL AND
                        length(ephemeral_key) = 32 AND length(compact_ciphertext) = 52)), one_time_key_id INTEGER
                REFERENCES ironwood_one_time_keys(id),
                UNIQUE (transaction_id, action_index)
            );
CREATE INDEX idx_ironwood_received_notes_account ON ironwood_received_notes (
                account_id ASC
            );
CREATE INDEX idx_ironwood_received_notes_address ON ironwood_received_notes (
                address_id ASC
            );
CREATE INDEX idx_ironwood_received_notes_tx ON ironwood_received_notes (
                transaction_id ASC
            );
CREATE INDEX idx_ironwood_received_notes_witness_stabilized ON ironwood_received_notes (
                witness_stabilized
            );
CREATE TABLE ironwood_received_note_spends (
                ironwood_received_note_id INTEGER NOT NULL
                    REFERENCES ironwood_received_notes(id) ON DELETE CASCADE,
                transaction_id INTEGER NOT NULL
                    REFERENCES transactions(id_tx) ON DELETE CASCADE,
                UNIQUE (ironwood_received_note_id, transaction_id)
            );
CREATE INDEX idx_ironwood_received_note_spends_note_id ON ironwood_received_note_spends (
                ironwood_received_note_id ASC
            );
CREATE INDEX idx_ironwood_received_note_spends_transaction_id ON ironwood_received_note_spends (
                transaction_id ASC
            );
CREATE VIEW v_received_outputs AS
                SELECT
                    sapling_received_notes.id AS id_within_pool_table,
                    sapling_received_notes.transaction_id,
                    2 AS pool,
                    sapling_received_notes.output_index,
                    account_id,
                    sapling_received_notes.value,
                    is_change,
                    sapling_received_notes.memo,
                    sent_notes.id AS sent_note_id,
                    sapling_received_notes.address_id
                FROM sapling_received_notes
                LEFT JOIN sent_notes
                ON (sent_notes.transaction_id, sent_notes.output_pool, sent_notes.output_index) =
                   (sapling_received_notes.transaction_id, 2, sapling_received_notes.output_index)
            UNION
                SELECT
                    orchard_received_notes.id AS id_within_pool_table,
                    orchard_received_notes.transaction_id,
                    3 AS pool,
                    orchard_received_notes.action_index AS output_index,
                    account_id,
                    orchard_received_notes.value,
                    is_change,
                    orchard_received_notes.memo,
                    sent_notes.id AS sent_note_id,
                    orchard_received_notes.address_id
                FROM orchard_received_notes
                LEFT JOIN sent_notes
                ON (sent_notes.transaction_id, sent_notes.output_pool, sent_notes.output_index) =
                   (orchard_received_notes.transaction_id, 3, orchard_received_notes.action_index)
            UNION
                SELECT
                    ironwood_received_notes.id AS id_within_pool_table,
                    ironwood_received_notes.transaction_id,
                    4 AS pool,
                    ironwood_received_notes.action_index AS output_index,
                    account_id,
                    ironwood_received_notes.value,
                    is_change,
                    ironwood_received_notes.memo,
                    sent_notes.id AS sent_note_id,
                    ironwood_received_notes.address_id
                FROM ironwood_received_notes
                LEFT JOIN sent_notes
                ON (sent_notes.transaction_id, sent_notes.output_pool, sent_notes.output_index) =
                   (ironwood_received_notes.transaction_id, 4, ironwood_received_notes.action_index)
            UNION
                SELECT
                    u.id AS id_within_pool_table,
                    u.transaction_id,
                    0 AS pool,
                    u.output_index,
                    u.account_id,
                    u.value_zat AS value,
                    0 AS is_change,
                    NULL AS memo,
                    sent_notes.id AS sent_note_id,
                    u.address_id
                FROM transparent_received_outputs u
                LEFT JOIN sent_notes
                ON (sent_notes.transaction_id, sent_notes.output_pool, sent_notes.output_index) =
                   (u.transaction_id, 0, u.output_index);
CREATE VIEW v_received_output_spends AS
            SELECT
                2 AS pool,
                s.sapling_received_note_id AS received_output_id,
                s.transaction_id,
                rn.account_id
            FROM sapling_received_note_spends s
            JOIN sapling_received_notes rn ON rn.id = s.sapling_received_note_id
            UNION
            SELECT
                3 AS pool,
                s.orchard_received_note_id AS received_output_id,
                s.transaction_id,
                rn.account_id
            FROM orchard_received_note_spends s
            JOIN orchard_received_notes rn ON rn.id = s.orchard_received_note_id
            UNION
            SELECT
                4 AS pool,
                s.ironwood_received_note_id AS received_output_id,
                s.transaction_id,
                rn.account_id
            FROM ironwood_received_note_spends s
            JOIN ironwood_received_notes rn ON rn.id = s.ironwood_received_note_id
            UNION
            SELECT
                0 AS pool,
                s.transparent_received_output_id AS received_output_id,
                s.transaction_id,
                rn.account_id
            FROM transparent_received_output_spends s
            JOIN transparent_received_outputs rn ON rn.id = s.transparent_received_output_id;
CREATE TABLE sapling_tree_retained_checkpoints (
                checkpoint_id INTEGER PRIMARY KEY
            );
CREATE TABLE orchard_tree_retained_checkpoints (
                checkpoint_id INTEGER PRIMARY KEY
            );
CREATE TABLE "tx_retrieval_queue" (
                txid BLOB NOT NULL,
                query_type INTEGER NOT NULL,
                dependent_transaction_id INTEGER
                    REFERENCES transactions(id_tx) ON DELETE CASCADE, policy_generation INTEGER NOT NULL DEFAULT 0, reconfirm_mined INTEGER NOT NULL DEFAULT 0,
                CONSTRAINT tx_retrieval_intent UNIQUE (txid, query_type)
            );
CREATE INDEX idx_tx_retrieval_queue_dependent_tx
            ON tx_retrieval_queue (dependent_transaction_id);
CREATE TABLE ironwood_memo_retrieval_queue (
                received_note_id INTEGER PRIMARY KEY
                    REFERENCES ironwood_received_notes(id) ON DELETE CASCADE,
                commitment_tree_position INTEGER NOT NULL UNIQUE
                    CHECK (commitment_tree_position >= 0)
            );
CREATE TABLE ironwood_enhance_outgoing_queue (
                commitment_tree_position INTEGER PRIMARY KEY
                    CHECK (commitment_tree_position >= 0),
                transaction_id INTEGER NOT NULL
                    REFERENCES transactions(id_tx) ON DELETE CASCADE,
                output_index INTEGER NOT NULL CHECK (output_index >= 0),
                nullifier BLOB NOT NULL CHECK (length(nullifier) = 32),
                cmx BLOB NOT NULL CHECK (length(cmx) = 32),
                ephemeral_key BLOB NOT NULL CHECK (length(ephemeral_key) = 32),
                compact_ciphertext BLOB NOT NULL CHECK (length(compact_ciphertext) = 52),
                not_recoverable INTEGER NOT NULL DEFAULT 0 CHECK (not_recoverable IN (0, 1)),
                UNIQUE(transaction_id, output_index)
            );
CREATE TABLE ironwood_enhance_outgoing_accounts (
                commitment_tree_position INTEGER NOT NULL
                    REFERENCES ironwood_enhance_outgoing_queue(commitment_tree_position)
                    ON DELETE CASCADE,
                account_id INTEGER NOT NULL
                    REFERENCES accounts(id) ON DELETE CASCADE,
                PRIMARY KEY(commitment_tree_position, account_id)
            );
CREATE TABLE ironwood_enhance_discovery_queue (
                transaction_id INTEGER PRIMARY KEY
                    REFERENCES transactions(id_tx) ON DELETE CASCADE,
                suspended INTEGER NOT NULL DEFAULT 0 CHECK (suspended IN (0, 1))
            );
CREATE TABLE ironwood_enhance_metadata_queue (
                transaction_id INTEGER PRIMARY KEY REFERENCES transactions(id_tx) ON DELETE CASCADE,
                commitment_tree_position INTEGER UNIQUE CHECK (commitment_tree_position >= 0),
                output_index INTEGER CHECK (output_index >= 0),
                compact_bound INTEGER NOT NULL DEFAULT 0 CHECK (compact_bound IN (0, 1)),
                CHECK ((commitment_tree_position IS NULL) = (output_index IS NULL)),
                CHECK (compact_bound = 0 OR commitment_tree_position IS NOT NULL)
            );
CREATE VIEW v_address_uses AS
                SELECT orn.address_id, orn.account_id, orn.transaction_id, t.mined_height,
                       a.key_scope, a.diversifier_index_be, a.transparent_child_index
                FROM orchard_received_notes orn
                JOIN addresses a ON a.id = orn.address_id
                JOIN transactions t ON t.id_tx = orn.transaction_id
            UNION
                SELECT irn.address_id, irn.account_id, irn.transaction_id, t.mined_height,
                       a.key_scope, a.diversifier_index_be, a.transparent_child_index
                FROM ironwood_received_notes irn
                JOIN addresses a ON a.id = irn.address_id
                JOIN transactions t ON t.id_tx = irn.transaction_id
            UNION
                SELECT srn.address_id, srn.account_id, srn.transaction_id, t.mined_height,
                       a.key_scope, a.diversifier_index_be, a.transparent_child_index
                FROM sapling_received_notes srn
                JOIN addresses a ON a.id = srn.address_id
                JOIN transactions t ON t.id_tx = srn.transaction_id
            UNION
                SELECT tro.address_id, tro.account_id, tro.transaction_id, t.mined_height,
                       a.key_scope, a.diversifier_index_be, a.transparent_child_index
                FROM transparent_received_outputs tro
                JOIN addresses a ON a.id = tro.address_id
                JOIN transactions t ON t.id_tx = tro.transaction_id;
CREATE TABLE "addresses" (
                id INTEGER NOT NULL PRIMARY KEY,
                account_id INTEGER NOT NULL
                    REFERENCES accounts(id) ON DELETE CASCADE,
                key_scope INTEGER NOT NULL,
                diversifier_index_be BLOB,
                address TEXT NOT NULL,
                transparent_child_index INTEGER,
                cached_transparent_receiver_address TEXT,
                exposed_at_height INTEGER,
                receiver_flags INTEGER NOT NULL,
                transparent_receiver_next_check_time INTEGER,
                imported_transparent_receiver_pubkey BLOB,
                imported_transparent_receiver_script BLOB,
                UNIQUE (account_id, key_scope, diversifier_index_be),
                UNIQUE (imported_transparent_receiver_pubkey),
                UNIQUE (imported_transparent_receiver_script),
                CONSTRAINT ck_addr_transparent_index_consistency CHECK (
                    (transparent_child_index IS NULL OR diversifier_index_be < x'0000000F00000000000000')
                    AND (
                        (
                            cached_transparent_receiver_address IS NULL
                            AND transparent_child_index IS NULL
                            AND imported_transparent_receiver_pubkey IS NULL
                            AND imported_transparent_receiver_script IS NULL
                        )
                        OR (
                            cached_transparent_receiver_address IS NOT NULL
                            AND (
                                (transparent_child_index IS NULL) == (
                                    key_scope = -1 AND (
                                        (imported_transparent_receiver_pubkey IS NULL) !=
                                          (imported_transparent_receiver_script IS NULL)
                                    )
                                )
                            )
                        )
                    )
                ),
                CONSTRAINT ck_addr_foreign_or_diversified CHECK (
                    (diversifier_index_be IS NULL) == (key_scope = -1)
                )
            );
CREATE INDEX idx_addresses_accounts ON addresses (
                account_id ASC
            );
CREATE INDEX idx_addresses_indices ON addresses (
                diversifier_index_be ASC
            );
CREATE INDEX idx_addresses_pubkeys ON addresses (
                imported_transparent_receiver_pubkey ASC
            );
CREATE INDEX idx_addresses_t_indices ON addresses (
                transparent_child_index ASC
            );
CREATE UNIQUE INDEX idx_addresses_cached_transparent_receiver_address
                 ON addresses (cached_transparent_receiver_address ASC);
CREATE INDEX idx_transparent_received_outputs_value_zat
                 ON transparent_received_outputs (value_zat DESC);
CREATE TABLE "accounts" (
                id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
                name TEXT,
                uuid BLOB NOT NULL,
                account_kind INTEGER NOT NULL DEFAULT 0,
                key_source TEXT,
                hd_seed_fingerprint BLOB,
                hd_account_index INTEGER,
                ufvk TEXT,
                uivk TEXT NOT NULL,
                orchard_ivk_item_cache BLOB,
                sapling_ivk_item_cache BLOB,
                p2pkh_ivk_item_cache BLOB,
                p2sh_ivk_item_cache BLOB,
                birthday_height INTEGER NOT NULL,
                birthday_sapling_tree_size INTEGER,
                birthday_orchard_tree_size INTEGER,
                recover_until_height INTEGER,
                has_spend_key INTEGER NOT NULL DEFAULT 1,
                zcashd_legacy_address_index INTEGER NOT NULL DEFAULT -1,
                CHECK (
                  (
                    account_kind = 0
                    AND hd_seed_fingerprint IS NOT NULL
                    AND hd_account_index IS NOT NULL
                    AND ufvk IS NOT NULL
                  )
                  OR
                  (
                    account_kind = 1
                    AND (hd_seed_fingerprint IS NULL) = (hd_account_index IS NULL)
                  )
                ),
                CHECK (
                  NOT (p2pkh_ivk_item_cache IS NOT NULL AND p2sh_ivk_item_cache IS NOT NULL)
                )
            );
CREATE UNIQUE INDEX accounts_uuid ON accounts (uuid);
CREATE UNIQUE INDEX accounts_ufvk ON accounts (ufvk);
CREATE UNIQUE INDEX accounts_uivk ON accounts (uivk);
CREATE UNIQUE INDEX hd_account ON accounts (hd_seed_fingerprint, hd_account_index, zcashd_legacy_address_index);
CREATE UNIQUE INDEX accounts_orchard_ivk ON accounts (orchard_ivk_item_cache);
CREATE UNIQUE INDEX accounts_sapling_ivk ON accounts (sapling_ivk_item_cache);
CREATE UNIQUE INDEX accounts_p2pkh_ivk ON accounts (p2pkh_ivk_item_cache);
CREATE UNIQUE INDEX accounts_p2sh_ivk ON accounts (p2sh_ivk_item_cache);
CREATE TABLE tpir_meta (
                id INTEGER PRIMARY KEY CHECK (id = 0),
                applied_mode INTEGER NOT NULL CHECK (applied_mode IN (0, 2)),
                policy_generation INTEGER NOT NULL CHECK (policy_generation >= 0),
                min_reader_version INTEGER NOT NULL CHECK (min_reader_version >= 1)
            );
CREATE TABLE tpir_output_origins (
                output_id INTEGER NOT NULL
                    REFERENCES transparent_received_outputs(id) ON DELETE CASCADE,
                origin INTEGER NOT NULL CHECK (origin IN (0, 1, 2, 3)),
                UNIQUE (output_id, origin)
            );
CREATE TABLE tpir_spend_origins (
                spending_transaction_id INTEGER NOT NULL
                    REFERENCES transactions(id_tx) ON DELETE CASCADE,
                prevout_txid BLOB NOT NULL,
                prevout_output_index INTEGER NOT NULL,
                origin INTEGER NOT NULL CHECK (origin IN (0, 1, 2, 3)),
                UNIQUE (spending_transaction_id, prevout_txid, prevout_output_index, origin)
            );
CREATE TABLE "ironwood_enhance_routing" (
                transaction_id INTEGER PRIMARY KEY
                    REFERENCES transactions(id_tx) ON DELETE CASCADE,
                route INTEGER NOT NULL CHECK (route IN (0, 1, 2)),
                history_expiry_height INTEGER
                    CHECK (history_expiry_height >= 0 AND history_expiry_height < 500000000)
            , has_transparent_outputs INTEGER
                 CHECK (has_transparent_outputs IN (0, 1)));
CREATE TABLE tpir_candidate_windows (
                account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
                key_scope INTEGER NOT NULL CHECK (key_scope IN (0, 1, 2)),
                end_index INTEGER NOT NULL CHECK (end_index >= 0 AND end_index <= 2147483648),
                PRIMARY KEY (account_id, key_scope)
            );
CREATE TABLE tpir_revisions (
                id INTEGER PRIMARY KEY,
                source BLOB NOT NULL,
                revision BLOB NOT NULL,
                lineage INTEGER NOT NULL CHECK (lineage >= 0),
                sealed INTEGER NOT NULL CHECK (sealed IN (0, 1)),
                publication_height INTEGER NOT NULL CHECK (publication_height >= 0),
                publication_hash BLOB NOT NULL,
                UNIQUE (source, revision),
                UNIQUE (source, lineage)
            );
CREATE TABLE tpir_receive_events (
                id INTEGER PRIMARY KEY,
                account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
                txid BLOB NOT NULL,
                output_index INTEGER NOT NULL CHECK (output_index >= 0),
                script BLOB NOT NULL,
                value_zat INTEGER NOT NULL CHECK (value_zat >= 0),
                coinbase INTEGER NOT NULL CHECK (coinbase IN (0, 1)),
                mined_height INTEGER CHECK (mined_height >= 0),
                UNIQUE (txid, output_index)
            );
CREATE TABLE tpir_receive_observations (
                receive_id INTEGER NOT NULL REFERENCES tpir_receive_events(id) ON DELETE CASCADE,
                revision_id INTEGER NOT NULL REFERENCES tpir_revisions(id),
                PRIMARY KEY (receive_id, revision_id)
            );
CREATE TABLE tpir_spend_events (
                id INTEGER PRIMARY KEY,
                account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
                spending_txid BLOB NOT NULL,
                input_index INTEGER NOT NULL CHECK (input_index >= 0),
                prevout_txid BLOB NOT NULL,
                prevout_output_index INTEGER NOT NULL CHECK (prevout_output_index >= 0),
                prevout_script BLOB NOT NULL,
                mined_height INTEGER CHECK (mined_height >= 0),
                UNIQUE (spending_txid, input_index)
            );
CREATE TABLE tpir_spend_observations (
                spend_id INTEGER NOT NULL REFERENCES tpir_spend_events(id) ON DELETE CASCADE,
                revision_id INTEGER NOT NULL REFERENCES tpir_revisions(id),
                PRIMARY KEY (spend_id, revision_id)
            );
CREATE TABLE tpir_coverage (
                id INTEGER PRIMARY KEY,
                account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
                script BLOB NOT NULL,
                from_height INTEGER NOT NULL CHECK (from_height >= 0),
                through_height INTEGER NOT NULL,
                anchor_height INTEGER NOT NULL,
                anchor_hash BLOB NOT NULL,
                revision_id INTEGER NOT NULL REFERENCES tpir_revisions(id),
                supported INTEGER NOT NULL CHECK (supported IN (0, 1)),
                CHECK (from_height <= through_height AND through_height <= anchor_height)
            );
CREATE TABLE tpir_pending_pages (
                id INTEGER PRIMARY KEY,
                account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
                revision_id INTEGER NOT NULL REFERENCES tpir_revisions(id),
                page BLOB NOT NULL,
                from_height INTEGER NOT NULL CHECK (from_height >= 0),
                through_height INTEGER NOT NULL,
                target_height INTEGER NOT NULL,
                target_hash BLOB NOT NULL,
                UNIQUE (account_id, revision_id, page),
                CHECK (from_height <= through_height AND through_height <= target_height)
            );
CREATE TABLE tpir_pending_page_scripts (
                page_id INTEGER NOT NULL REFERENCES tpir_pending_pages(id) ON DELETE CASCADE,
                script BLOB NOT NULL,
                PRIMARY KEY (page_id, script)
            );
CREATE INDEX idx_tpir_coverage_script ON tpir_coverage (account_id, script);
CREATE INDEX idx_tpir_receive_events_account ON tpir_receive_events (account_id);
CREATE INDEX idx_tpir_spend_events_account ON tpir_spend_events (account_id);
CREATE INDEX idx_tpir_spend_events_prevout ON tpir_spend_events (prevout_txid, prevout_output_index);
CREATE TABLE tpir_active_accounts (
                account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE
            );
CREATE TABLE tpir_qualified_revisions (
                revision_id INTEGER PRIMARY KEY REFERENCES tpir_revisions(id)
            );
CREATE TABLE tpir_quarantined_sources (
                source BLOB PRIMARY KEY
            );
CREATE TABLE tpir_quarantined_accounts (
                account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE
            );
CREATE TABLE tpir_transaction_metadata (
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    txid BLOB NOT NULL CHECK (length(txid) = 32),
    revision_id INTEGER NOT NULL REFERENCES tpir_revisions(id) ON DELETE CASCADE,
    mined_height INTEGER NOT NULL CHECK (mined_height >= 0),
    fee_state INTEGER NOT NULL CHECK (fee_state IN (0, 1, 2)),
    fee_zat INTEGER CHECK (fee_zat >= 0 AND fee_zat <= 2100000000000000),
    input_count INTEGER NOT NULL CHECK (input_count >= 0 AND input_count <= 4294967295),
    shielded INTEGER NOT NULL CHECK (shielded IN (0, 1)),
    CHECK ((fee_state = 0 AND fee_zat IS NOT NULL) OR (fee_state != 0 AND fee_zat IS NULL)),
    CHECK (fee_state != 2 OR input_count = 0),
    PRIMARY KEY (account_id, txid, revision_id)
);
CREATE TABLE tpir_shared_derivations (
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    key_scope INTEGER NOT NULL CHECK (key_scope IN (0, 1, 2)),
    child_index INTEGER NOT NULL CHECK (child_index >= 0 AND child_index < 2147483648),
    PRIMARY KEY (account_id, key_scope, child_index)
);
CREATE TABLE ironwood_one_time_keys (
                id INTEGER PRIMARY KEY,
                account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
                purpose INTEGER NOT NULL CHECK (purpose BETWEEN 0 AND 255),
                key_index BLOB NOT NULL CHECK (typeof(key_index) = 'blob' AND length(key_index) = 8),
                receiver BLOB NOT NULL CHECK (typeof(receiver) = 'blob' AND length(receiver) = 43),
                funding_height INTEGER CHECK (funding_height BETWEEN 0 AND 4294967295),
                used INTEGER NOT NULL DEFAULT 0 CHECK (used IN (0, 1)),
                reserved_at INTEGER,
                released_at INTEGER,
                reservation_floor INTEGER,
                UNIQUE (account_id, purpose, key_index)
            );
CREATE INDEX idx_ironwood_received_notes_one_time_key ON ironwood_received_notes (
                one_time_key_id ASC
            ) WHERE one_time_key_id IS NOT NULL;
CREATE TABLE ironwood_one_time_operations (
                id INTEGER PRIMARY KEY,
                one_time_key_id INTEGER NOT NULL REFERENCES ironwood_one_time_keys(id) ON DELETE CASCADE,
                request TEXT UNIQUE,
                reference TEXT,
                memo TEXT,
                deadline INTEGER NOT NULL,
                begun_at INTEGER NOT NULL,
                started INTEGER NOT NULL DEFAULT 0 CHECK (started IN (0, 1)),
                funded INTEGER NOT NULL DEFAULT 0 CHECK (funded IN (0, 1)),
                rejected INTEGER NOT NULL DEFAULT 0 CHECK (rejected IN (0, 1)),
                observed_at INTEGER NOT NULL DEFAULT 0,
                expectation INTEGER NOT NULL DEFAULT 0 CHECK (expectation BETWEEN 0 AND 255),
                expected_value INTEGER CHECK (expected_value > 0),
                CHECK (request IS NOT NULL OR reference IS NOT NULL)
            );
CREATE INDEX idx_ironwood_one_time_operations_key
                ON ironwood_one_time_operations(one_time_key_id);
CREATE TABLE ironwood_one_time_recovery (
                account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
                enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
                generation INTEGER NOT NULL DEFAULT 0 CHECK (generation >= 0),
                history_revision BLOB NOT NULL DEFAULT X'0000000000000000'
                    CHECK (length(history_revision) = 8),
                filter_height INTEGER CHECK (filter_height BETWEEN 0 AND 4294967295),
                filter_hash BLOB CHECK (length(filter_hash) = 32),
                restore_height INTEGER CHECK (restore_height BETWEEN 0 AND 4294967295),
                restore_next BLOB NOT NULL DEFAULT X'0000000000000000' CHECK (length(restore_next) = 8),
                restore_gap INTEGER NOT NULL DEFAULT 0 CHECK (restore_gap BETWEEN 0 AND 4),
                restore_done INTEGER NOT NULL DEFAULT 0 CHECK (restore_done IN (0, 1)),
                manual_active INTEGER NOT NULL DEFAULT 0 CHECK (manual_active IN (0, 1)),
                manual_purpose INTEGER NOT NULL DEFAULT 0 CHECK (manual_purpose IN (0, 1)),
                manual_next BLOB NOT NULL DEFAULT X'0000000000000000' CHECK (length(manual_next) = 8),
                manual_end BLOB CHECK (length(manual_end) = 8),
                manual_height INTEGER CHECK (manual_height BETWEEN 0 AND 4294967295), receive_end BLOB NOT NULL
                DEFAULT X'0000000000000000' CHECK (length(receive_end) = 8), upgrade_required INTEGER NOT NULL
                DEFAULT 0 CHECK (upgrade_required IN (0, 1)), used INTEGER NOT NULL DEFAULT 0
                CHECK (used IN (0, 1)),
                CHECK ((filter_height IS NULL) = (filter_hash IS NULL))
            );
CREATE TABLE ironwood_one_time_lookups (
                one_time_key_id INTEGER PRIMARY KEY REFERENCES ironwood_one_time_keys(id) ON DELETE CASCADE,
                target_height INTEGER CHECK (target_height BETWEEN 0 AND 4294967295),
                reasons INTEGER NOT NULL DEFAULT 0 CHECK (reasons BETWEEN 0 AND 7),
                done_height INTEGER CHECK (done_height BETWEEN 0 AND 4294967295),
                done_from INTEGER CHECK (done_from BETWEEN 0 AND 4294967295),
                start_height INTEGER NOT NULL DEFAULT 0 CHECK (start_height BETWEEN 0 AND 4294967295),
                checked_height INTEGER CHECK (checked_height BETWEEN 0 AND 4294967295),
                inventory BLOB CHECK (length(inventory) = 32),
                shard INTEGER CHECK (shard BETWEEN 0 AND 4294967295),
                segment INTEGER CHECK (segment BETWEEN 0 AND 4294967295),
                last_record BLOB CHECK (length(last_record) = 289),
                read_complete INTEGER NOT NULL DEFAULT 0 CHECK (read_complete IN (0, 1)),
                attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
                next_attempt_at INTEGER NOT NULL DEFAULT 0,
                CHECK ((inventory IS NULL) = (shard IS NULL)
                    AND (inventory IS NULL) = (segment IS NULL)),
                CHECK (inventory IS NOT NULL OR last_record IS NULL)
            );
CREATE TABLE ironwood_one_time_payment_recovery (
                one_time_key_id INTEGER NOT NULL REFERENCES ironwood_one_time_keys(id) ON DELETE CASCADE,
                txid BLOB NOT NULL CHECK (length(txid) = 32),
                action_index INTEGER NOT NULL CHECK (action_index BETWEEN 0 AND 4294967295),
                height INTEGER NOT NULL CHECK (height BETWEEN 0 AND 4294967295),
                block_hash BLOB NOT NULL CHECK (length(block_hash) = 32),
                tx_index INTEGER NOT NULL CHECK (tx_index BETWEEN 0 AND 65535),
                position INTEGER NOT NULL CHECK (position BETWEEN 0 AND 4294967295),
                encrypted_note BLOB NOT NULL CHECK (length(encrypted_note) = 148),
                directory BLOB CHECK (length(directory) = 32),
                companion BLOB CHECK (length(companion) = 32),
                ordinal INTEGER CHECK (ordinal BETWEEN 0 AND 4294967295),
                witness BLOB CHECK (length(witness) = 512),
                witness_height INTEGER CHECK (witness_height BETWEEN 0 AND 4294967295),
                witness_hash BLOB CHECK (length(witness_hash) = 32),
                witness_size INTEGER CHECK (witness_size BETWEEN 0 AND 4294967296),
                PRIMARY KEY (txid, action_index),
                CHECK ((directory IS NULL) = (ordinal IS NULL)
                    AND (directory IS NULL) = (companion IS NULL)),
                CHECK ((witness IS NULL OR directory IS NOT NULL)
                    AND (witness IS NULL) = (witness_height IS NULL)
                    AND (witness IS NULL) = (witness_hash IS NULL)
                    AND (witness IS NULL) = (witness_size IS NULL))
            );
CREATE TABLE ironwood_spend_journal (
                block_height INTEGER NOT NULL CHECK (block_height BETWEEN 0 AND 4294967295),
                tx_index INTEGER NOT NULL CHECK (tx_index BETWEEN 0 AND 65535),
                txid BLOB NOT NULL CHECK (length(txid) = 32),
                PRIMARY KEY (block_height, tx_index)
            );
CREATE TABLE ironwood_spend_journal_nullifiers (
                block_height INTEGER NOT NULL,
                tx_index INTEGER NOT NULL,
                action_index INTEGER NOT NULL CHECK (action_index >= 0),
                nf BLOB NOT NULL CHECK (length(nf) = 32),
                PRIMARY KEY (block_height, tx_index, action_index),
                FOREIGN KEY (block_height, tx_index)
                    REFERENCES ironwood_spend_journal(block_height, tx_index) ON DELETE CASCADE
            );
CREATE INDEX idx_ironwood_spend_journal_nullifiers_nf
                ON ironwood_spend_journal_nullifiers(nf);
CREATE TABLE ironwood_journal_coverage (
                account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
                start_height INTEGER NOT NULL CHECK (start_height BETWEEN 0 AND 4294967295),
                end_height INTEGER NOT NULL
                    CHECK (end_height > start_height AND end_height <= 4294967296),
                PRIMARY KEY (account_id, start_height)
            );
CREATE TABLE ironwood_one_time_operation_receipts (
                operation_id INTEGER NOT NULL REFERENCES ironwood_one_time_operations(id) ON DELETE CASCADE,
                txid BLOB NOT NULL CHECK (length(txid) = 32),
                PRIMARY KEY (operation_id, txid)
             );
CREATE TABLE ironwood_one_time_disputed_receipts (
                note_id INTEGER PRIMARY KEY REFERENCES ironwood_received_notes(id) ON DELETE CASCADE
             );
CREATE TABLE ironwood_one_time_unchecked_raw (
                transaction_id INTEGER PRIMARY KEY REFERENCES transactions(id_tx) ON DELETE CASCADE
             );
CREATE VIEW v_transactions AS
WITH
notes AS (
    -- Outputs received in this transaction
    SELECT ro.account_id              AS account_id,
           ro.transaction_id          AS transaction_id,
           ro.pool                    AS pool,
           id_within_pool_table,
           ro.value                   AS value,
           ro.value                   AS received_value,
           0                          AS spent_value,
           0                          AS spent_note_count,
           CASE
                WHEN ro.is_change THEN 1
                ELSE 0
           END AS change_note_count,
           CASE
                WHEN ro.is_change THEN 0
                ELSE 1
           END AS received_count,
           CASE
             WHEN (ro.memo IS NULL OR ro.memo = X'F6')
               THEN 0
             ELSE 1
           END AS memo_present,
           -- The wallet cannot receive transparent outputs in shielding transactions.
           CASE
             WHEN ro.pool = 0
               THEN 1
             ELSE 0
           END AS does_not_match_shielding
    -- A private receipt whose transaction label raw bytes disproved is not received in it.
    FROM (SELECT * FROM v_received_outputs
          WHERE NOT (pool = 4 AND id_within_pool_table IN
              (SELECT note_id FROM ironwood_one_time_disputed_receipts))) ro
    UNION
    -- Outputs spent in this transaction
    SELECT ro.account_id              AS account_id,
           ros.transaction_id         AS transaction_id,
           ro.pool                    AS pool,
           id_within_pool_table,
           -ro.value                  AS value,
           0                          AS received_value,
           ro.value                   AS spent_value,
           1                          AS spent_note_count,
           0                          AS change_note_count,
           0                          AS received_count,
           0                          AS memo_present,
           -- The wallet cannot spend shielded outputs in shielding transactions.
           CASE
             WHEN ro.pool != 0
               THEN 1
             ELSE 0
           END AS does_not_match_shielding
    FROM v_received_outputs ro
    JOIN v_received_output_spends ros
         ON ros.pool = ro.pool
         AND ros.received_output_id = ro.id_within_pool_table
),
-- What each account spent and received in each pool, per transaction. A pool the account
-- received value in but spent nothing from is a pool that value crossed into from
-- elsewhere, which is what `pool_crossings` below is built on.
notes_by_pool AS (
    SELECT account_id, transaction_id, pool,
           SUM(spent_note_count)                   AS spent_note_count,
           SUM(received_count + change_note_count) AS received_note_count,
           SUM(received_value)                     AS received_value
    FROM notes
    GROUP BY account_id, transaction_id, pool
),
-- Obtain a count of the notes that the wallet created in each transaction,
-- not counting change notes.
sent_note_counts AS (
    SELECT sent_notes.from_account_id     AS account_id,
           sent_notes.transaction_id      AS transaction_id,
           COUNT(DISTINCT sent_notes.id)  AS sent_notes,
           SUM(
             CASE
               WHEN (sent_notes.memo IS NULL OR sent_notes.memo = X'F6' OR ro.transaction_id IS NOT NULL)
                 THEN 0
               ELSE 1
             END
           ) AS memo_count
    FROM sent_notes
    LEFT JOIN v_received_outputs ro ON sent_notes.id = ro.sent_note_id
    WHERE COALESCE(ro.is_change, 0) = 0
    -- Group by the sending account. A bare `account_id` here would resolve to the joined
    -- `ro.account_id`, splitting one sender's notes into a group per receiving account.
    GROUP BY sent_notes.from_account_id, sent_notes.transaction_id
),
-- Identifies the transactions that are wallet-internal transfers moving an account's own
-- funds between shielded pools, and reports the value that crossed. `crossing_value` is
-- non-NULL exactly for such a transaction, so it carries both the classification and the
-- amount; see the `pool_crossing_value` column below.
pool_crossings AS (
    SELECT notes_by_pool.account_id     AS account_id,
           notes_by_pool.transaction_id AS transaction_id,
           CASE WHEN (
                -- Every note spent and every output received by the wallet is shielded.
                SUM(CASE WHEN notes_by_pool.pool = 0 THEN notes_by_pool.spent_note_count + notes_by_pool.received_note_count ELSE 0 END) = 0
                -- The transaction spends at least one of the account's notes.
                AND SUM(notes_by_pool.spent_note_count) > 0
                -- At least one output was received in a pool the account spent nothing
                -- from, so value crossed between pools.
                AND SUM(CASE WHEN notes_by_pool.spent_note_count = 0 THEN notes_by_pool.received_note_count ELSE 0 END) > 0
                -- We do not know about any external outputs of the transaction.
                AND MAX(COALESCE(sent_note_counts.sent_notes, 0)) = 0
           )
           -- The total value received in the pools the account did not spend from. The
           -- condition above guarantees at least one such output, so when this branch is
           -- taken the sum is never NULL.
           THEN SUM(CASE WHEN notes_by_pool.spent_note_count = 0 THEN notes_by_pool.received_value ELSE 0 END)
           END AS crossing_value
    FROM notes_by_pool
    LEFT JOIN sent_note_counts
         ON sent_note_counts.account_id = notes_by_pool.account_id
         AND sent_note_counts.transaction_id = notes_by_pool.transaction_id
    GROUP BY notes_by_pool.account_id, notes_by_pool.transaction_id
),
blocks_max_height AS (
    SELECT MAX(blocks.height) AS max_height FROM blocks
)
SELECT accounts.uuid                AS account_uuid,
       transactions.mined_height    AS mined_height,
       transactions.txid            AS txid,
       transactions.tx_index        AS tx_index,
       COALESCE(transactions.expiry_height, (SELECT history_expiry_height
        FROM ironwood_enhance_routing WHERE transaction_id = transactions.id_tx AND route = 0))
           AS expiry_height,
       transactions.raw             AS raw,
       SUM(notes.value)             AS account_balance_delta,
       SUM(notes.spent_value)       AS total_spent,
       SUM(notes.received_value)    AS total_received,
       transactions.fee             AS fee_paid,
       SUM(notes.change_note_count) > 0  AS has_change,
       MAX(COALESCE(sent_note_counts.sent_notes, 0))  AS sent_note_count,
       SUM(notes.received_count)         AS received_note_count,
       SUM(notes.memo_present) + MAX(COALESCE(sent_note_counts.memo_count, 0)) AS memo_count,
       blocks.time                       AS block_time,
       (
            transactions.mined_height IS NULL
            AND transactions.expiry_height BETWEEN 1 AND blocks_max_height.max_height
       ) AS expired_unmined,
       SUM(notes.spent_note_count) AS spent_note_count,
       (
            -- All of the wallet-spent and wallet-received notes are consistent with a
            -- shielding transaction.
            SUM(notes.does_not_match_shielding) = 0
            -- The transaction contains at least one wallet-spent output.
            AND SUM(notes.spent_note_count) > 0
            -- The transaction contains at least one wallet-received note.
            AND (SUM(notes.received_count) + SUM(notes.change_note_count)) > 0
            -- We do not know about any external outputs of the transaction.
            AND MAX(COALESCE(sent_note_counts.sent_notes, 0)) = 0
       ) AS is_shielding,
       -- The value that crossed pools, when this transaction is a wallet-internal transfer
       -- between shielded pools; NULL when it is not such a transfer. A transaction is one
       -- exactly when this column is non-NULL.
       pool_crossings.crossing_value AS pool_crossing_value,
       transactions.trust_status,
       transactions.zip318_kind
FROM notes
JOIN accounts ON accounts.id = notes.account_id
JOIN transactions ON transactions.id_tx = notes.transaction_id
LEFT JOIN blocks_max_height
LEFT JOIN blocks ON blocks.height = transactions.mined_height
LEFT JOIN sent_note_counts
     ON sent_note_counts.account_id = notes.account_id
     AND sent_note_counts.transaction_id = notes.transaction_id
LEFT JOIN pool_crossings
     ON pool_crossings.account_id = notes.account_id
     AND pool_crossings.transaction_id = notes.transaction_id
GROUP BY notes.account_id, notes.transaction_id;
CREATE VIEW v_tx_outputs AS
WITH unioned AS (
    -- select all outputs received by the wallet
    SELECT t.id_tx                      AS transaction_id,
           t.txid                       AS txid,
           t.mined_height               AS mined_height,
           IFNULL(t.trust_status, 0)    AS trust_status,
           ro.pool                      AS output_pool,
           ro.output_index              AS output_index,
           from_account.uuid            AS from_account_uuid,
           to_account.uuid              AS to_account_uuid,
           -- for a transparent output, the address at which it was received is
           -- the transparent receiver itself, not a unified address containing it
           CASE ro.pool
                WHEN 0 THEN a.cached_transparent_receiver_address
                ELSE a.address
           END                          AS to_address,
           0                            AS is_sent_row,
           a.diversifier_index_be       AS diversifier_index_be,
           ro.value                     AS value,
           ro.is_change                 AS is_change,
           ro.memo                      AS memo,
           a.key_scope                  AS recipient_key_scope
    -- A private receipt whose transaction label raw bytes disproved is not an output of it.
    FROM (SELECT * FROM v_received_outputs
          WHERE NOT (pool = 4 AND id_within_pool_table IN
              (SELECT note_id FROM ironwood_one_time_disputed_receipts))) ro
    JOIN transactions t
        ON t.id_tx = ro.transaction_id
    LEFT JOIN addresses a ON a.id = ro.address_id
    -- join to the sent_notes table to obtain `from_account_id`
    LEFT JOIN sent_notes ON sent_notes.id = ro.sent_note_id
    -- join on the accounts table to obtain account UUIDs
    LEFT JOIN accounts from_account ON from_account.id = sent_notes.from_account_id
    LEFT JOIN accounts to_account ON to_account.id = ro.account_id
    UNION ALL
    -- select all outputs sent by the wallet
    SELECT t.id_tx                      AS transaction_id,
           t.txid                       AS txid,
           t.mined_height               AS mined_height,
           IFNULL(t.trust_status, 0)    AS trust_status,
           sent_notes.output_pool       AS output_pool,
           sent_notes.output_index      AS output_index,
           from_account.uuid            AS from_account_uuid,
           NULL                         AS to_account_uuid,
           sent_notes.to_address        AS to_address,
           1                            AS is_sent_row,
           NULL                         AS diversifier_index_be,
           sent_notes.value             AS value,
           0                            AS is_change,
           sent_notes.memo              AS memo,
           NULL                         AS recipient_key_scope
    FROM sent_notes
    JOIN transactions t
        ON t.id_tx = sent_notes.transaction_id
    LEFT JOIN v_received_outputs ro ON ro.sent_note_id = sent_notes.id
    -- join on the accounts table to obtain account UUIDs
    LEFT JOIN accounts from_account ON from_account.id = sent_notes.from_account_id
)
-- merge duplicate rows while retaining maximum information
SELECT
    transaction_id,
    MAX(txid)                   AS txid,
    MAX(mined_height)           AS tx_mined_height,
    MIN(trust_status)           AS tx_trust_status,
    output_pool,
    output_index,
    MAX(from_account_uuid)      AS from_account_uuid,
    MAX(to_account_uuid)        AS to_account_uuid,
    -- the recipient address recorded when the wallet created the output is
    -- authoritative; the receiving address is reported only for outputs the
    -- wallet did not create
    COALESCE(
        MAX(CASE WHEN is_sent_row THEN to_address END),
        MAX(CASE WHEN NOT is_sent_row THEN to_address END)
    )                           AS to_address,
    MAX(value)                  AS value,
    MAX(is_change)              AS is_change,
    MAX(memo)                   AS memo,
    MAX(recipient_key_scope)    AS recipient_key_scope
FROM unioned
GROUP BY transaction_id, output_pool, output_index;
CREATE TABLE tx_reconfirmation_receipts (
        transaction_id INTEGER PRIMARY KEY REFERENCES transactions(id_tx) ON DELETE CASCADE,
        mined_height INTEGER NOT NULL CHECK (typeof(mined_height) = 'integer' AND mined_height BETWEEN 0 AND 4294967295),
        block_hash BLOB NOT NULL CHECK (typeof(block_hash) = 'blob' AND length(block_hash) = 32),
        tx_index INTEGER CHECK (tx_index IS NULL OR (typeof(tx_index) = 'integer' AND tx_index BETWEEN 0 AND 65535)),
        replacement_observed INTEGER NOT NULL DEFAULT 0 CHECK (replacement_observed IN (0, 1))
    );
CREATE INDEX idx_tx_reconfirmation_receipts_height ON tx_reconfirmation_receipts(mined_height);
CREATE TABLE transparent_detail_work (
                transaction_id INTEGER PRIMARY KEY REFERENCES transactions(id_tx) ON DELETE CASCADE,
                reasons INTEGER NOT NULL CHECK (reasons > 0 AND reasons < 8),
                attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
                next_attempt_at INTEGER NOT NULL DEFAULT 0,
                attempted_at INTEGER,
                attempted_height INTEGER CHECK (attempted_height >= 0),
                last_outcome INTEGER CHECK (last_outcome BETWEEN 0 AND 6),
                last_map_sha256 BLOB CHECK (length(last_map_sha256) = 32)
            , content_failures INTEGER NOT NULL
                DEFAULT 0 CHECK (content_failures >= 0));
CREATE TABLE transparent_tx_display (
                transaction_id INTEGER PRIMARY KEY REFERENCES transactions(id_tx) ON DELETE CASCADE,
                coinbase INTEGER NOT NULL CHECK (coinbase IN (0, 1)),
                fee_zat INTEGER NOT NULL CHECK (fee_zat >= 0 AND fee_zat <= 2100000000000000),
                input_count INTEGER NOT NULL CHECK (input_count >= 0 AND input_count <= 4294967295),
                output_count INTEGER NOT NULL CHECK (output_count >= 0 AND output_count <= 4294967295),
                shielded INTEGER NOT NULL CHECK (shielded IN (0, 1)),
                sender_kind INTEGER NOT NULL CHECK (sender_kind IN (0, 1, 2, 3)),
                sender_hash BLOB CHECK (length(sender_hash) = 20),
                multiple_source_scripts INTEGER NOT NULL CHECK (multiple_source_scripts IN (0, 1)),
                shielded_and_transparent_funding INTEGER NOT NULL
                    CHECK (shielded_and_transparent_funding IN (0, 1)),
                shard_id INTEGER NOT NULL,
                revision INTEGER NOT NULL CHECK (revision >= 0),
                map_sha256 BLOB NOT NULL CHECK (length(map_sha256) = 32),
                looked_up_height INTEGER NOT NULL CHECK (looked_up_height >= 0),
                stored_at INTEGER NOT NULL,
                CHECK ((sender_kind IN (1, 2)) = (sender_hash IS NOT NULL)),
                CHECK ((sender_kind = 0) = (input_count = 0)),
                CHECK (coinbase = 0 OR (fee_zat = 0 AND input_count = 0)),
                CHECK (coinbase = 1 OR input_count > 0 OR shielded = 1),
                CHECK (multiple_source_scripts = 0 OR input_count >= 2),
                CHECK (shielded_and_transparent_funding = 0 OR (input_count > 0 AND shielded = 1))
            );
CREATE TABLE transparent_tx_display_outputs (
                transaction_id INTEGER NOT NULL
                    REFERENCES transparent_tx_display(transaction_id) ON DELETE CASCADE,
                output_index INTEGER NOT NULL CHECK (output_index IN (0, 1)),
                value_zat INTEGER NOT NULL CHECK (value_zat >= 0 AND value_zat <= 2100000000000000),
                address_kind INTEGER NOT NULL CHECK (address_kind IN (1, 2, 3)),
                address_hash BLOB CHECK (length(address_hash) = 20),
                CHECK ((address_kind = 3) = (address_hash IS NULL)),
                PRIMARY KEY (transaction_id, output_index)
            );
CREATE INDEX idx_transparent_spend_map_prevout ON transparent_spend_map (
                prevout_txid ASC,
                prevout_output_index ASC
            );
CREATE INDEX idx_transactions_mined_height ON transactions (mined_height ASC);
CREATE INDEX idx_addresses_account_scope_child ON addresses (
                account_id ASC,
                key_scope ASC,
                transparent_child_index ASC
            );
CREATE TABLE pq_transparent_proposals (
    id BLOB PRIMARY KEY NOT NULL CHECK(length(id) = 16),
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    expiry_height INTEGER NOT NULL CHECK(expiry_height BETWEEN 0 AND 4294967295),
    envelope BLOB NOT NULL,
    signed_tx BLOB,
    signed_reply_digest BLOB CHECK(length(signed_reply_digest) = 32),
    ironwood_anchor_height INTEGER,
    ironwood_anchor_hash BLOB CHECK(length(ironwood_anchor_hash) = 32)
);
CREATE TABLE transparent_outpoint_reservations (
    txid BLOB NOT NULL CHECK(length(txid) = 32),
    output_index INTEGER NOT NULL CHECK(output_index BETWEEN 0 AND 4294967295),
    proposal_id BLOB NOT NULL REFERENCES pq_transparent_proposals(id) ON DELETE CASCADE,
    PRIMARY KEY(txid, output_index)
);
CREATE INDEX idx_transparent_outpoint_reservations_proposal
            ON transparent_outpoint_reservations (proposal_id);
CREATE TABLE "pq_transparent_transactions" (
                txid BLOB PRIMARY KEY NOT NULL CHECK(length(txid) = 32),
                mined_height INTEGER NOT NULL CHECK(mined_height BETWEEN 0 AND 4294967295),
                raw BLOB NOT NULL
            );
CREATE TABLE pq_transparent_accounts (
    account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
    network INTEGER NOT NULL CHECK(network IN (0, 1, 2)),
    scheme INTEGER NOT NULL,
    profile INTEGER NOT NULL,
    derivation_version INTEGER NOT NULL,
    initial_scan_required INTEGER NOT NULL DEFAULT 1 CHECK(initial_scan_required IN (0, 1)),
    scan_generation INTEGER NOT NULL DEFAULT 0,
    target_height INTEGER,
    target_hash BLOB CHECK(length(target_hash) = 32),
    CHECK ((target_height IS NULL) = (target_hash IS NULL))
);
CREATE TABLE pq_transparent_keys (
    account_id INTEGER NOT NULL REFERENCES pq_transparent_accounts(account_id) ON DELETE CASCADE,
    scope INTEGER NOT NULL CHECK(scope IN (0, 1)),
    key_index INTEGER NOT NULL CHECK(key_index BETWEEN 0 AND 2147483646),
    public_key BLOB NOT NULL CHECK(length(public_key) = 40),
    commitment BLOB NOT NULL UNIQUE CHECK(length(commitment) = 32),
    issued INTEGER NOT NULL DEFAULT 0 CHECK(issued IN (0, 1)),
    settled INTEGER NOT NULL DEFAULT 0 CHECK(settled IN (0, 1)),
    scanned_start INTEGER CHECK(scanned_start >= 0),
    scanned_height INTEGER CHECK(scanned_height >= 0),
    scanned_hash BLOB CHECK(length(scanned_hash) = 32),
    CHECK ((scanned_start IS NULL) = (scanned_height IS NULL)),
    CHECK ((scanned_height IS NULL) = (scanned_hash IS NULL)),
    PRIMARY KEY (account_id, scope, key_index),
    CHECK (settled <= issued)
);
CREATE TABLE pq_transparent_receipts (
    txid BLOB NOT NULL CHECK(length(txid) = 32) REFERENCES pq_transparent_transactions(txid),
    output_index INTEGER NOT NULL CHECK(output_index BETWEEN 0 AND 4294967295),
    account_id INTEGER NOT NULL,
    scope INTEGER NOT NULL,
    key_index INTEGER NOT NULL,
    value_zat INTEGER NOT NULL CHECK(value_zat >= 0),
    spent_by BLOB CHECK(length(spent_by) = 32),
    PRIMARY KEY(txid, output_index),
    FOREIGN KEY(account_id, scope, key_index) REFERENCES pq_transparent_keys(account_id, scope, key_index) ON DELETE CASCADE
);
CREATE INDEX idx_pq_transparent_receipts_account_key
    ON pq_transparent_receipts (account_id, scope, key_index, spent_by);
CREATE TABLE ext_viewing_version(id INTEGER PRIMARY KEY CHECK(id=1),version INTEGER NOT NULL);
CREATE TABLE ext_viewing_accounts(account_uuid BLOB PRIMARY KEY CHECK(length(account_uuid)=16),metadata TEXT NOT NULL);
CREATE TABLE ext_viewing_addresses(account_uuid BLOB NOT NULL,address TEXT NOT NULL,diversifier TEXT NOT NULL,PRIMARY KEY(account_uuid,address));
CREATE TABLE ext_wallet_revision(id INTEGER PRIMARY KEY CHECK(id=1),epoch BLOB NOT NULL CHECK(typeof(epoch)='blob' AND length(epoch)=16),sequence INTEGER NOT NULL CHECK(typeof(sequence)='integer' AND sequence>=0));
CREATE TABLE ext_wallet_creation_snapshot(id INTEGER PRIMARY KEY CHECK(id=1),height INTEGER CHECK(height>=0 AND height<4294967295),hash BLOB CHECK(length(hash)=32),tree BLOB CHECK(length(tree)>0 AND length(tree)<=65536),CHECK((height IS NULL)=(hash IS NULL)),CHECK(tree IS NULL OR height IS NOT NULL));
CREATE TABLE ext_wallet_proposals(sequence INTEGER PRIMARY KEY CHECK(sequence>0),operation BLOB NOT NULL UNIQUE CHECK(typeof(operation)='blob' AND length(operation)=32),account BLOB NOT NULL CHECK(typeof(account)='blob' AND length(account)=16),plan BLOB NOT NULL CHECK(typeof(plan)='blob' AND length(plan)>0 AND length(plan)<=2097152),policy TEXT NOT NULL CHECK(typeof(policy)='text' AND length(policy)<=16384),revision TEXT NOT NULL CHECK(typeof(revision)='text' AND length(revision)<=64));
CREATE TABLE ext_wallet_proposal_intents(key TEXT PRIMARY KEY NOT NULL CHECK(length(key)=64),intent TEXT NOT NULL CHECK(length(intent)=64),operation BLOB NOT NULL UNIQUE REFERENCES ext_wallet_proposals(operation) CHECK(typeof(operation)='blob' AND length(operation)=32));
CREATE TABLE ext_wallet_pczt(operation BLOB PRIMARY KEY NOT NULL CHECK(typeof(operation)='blob' AND length(operation)=32),artifact TEXT NOT NULL CHECK(typeof(artifact)='text' AND length(artifact)=64),bytes BLOB NOT NULL CHECK(typeof(bytes)='blob' AND length(bytes)>0 AND length(bytes)<=4194304),FOREIGN KEY(operation) REFERENCES ext_wallet_proposals(operation));
CREATE TABLE ext_wallet_pczt_artifacts(sequence INTEGER PRIMARY KEY AUTOINCREMENT,operation BLOB NOT NULL CHECK(typeof(operation)='blob' AND length(operation)=32),artifact TEXT NOT NULL UNIQUE CHECK(typeof(artifact)='text' AND length(artifact)=64),bytes BLOB NOT NULL CHECK(typeof(bytes)='blob' AND length(bytes)>0 AND length(bytes)<=4194304),FOREIGN KEY(operation) REFERENCES ext_wallet_pczt(operation));
CREATE TABLE ext_wallet_finalized(operation BLOB NOT NULL REFERENCES ext_wallet_proposals(operation) CHECK(typeof(operation)='blob' AND length(operation)=32),step INTEGER NOT NULL CHECK(step>=0 AND step<=4294967295),artifact TEXT CHECK(artifact IS NULL OR (typeof(artifact)='text' AND length(artifact)=64)),txid BLOB NOT NULL CHECK(typeof(txid)='blob' AND length(txid)=32),bytes BLOB NOT NULL CHECK(typeof(bytes)='blob' AND length(bytes)>0 AND length(bytes)<=4194304),digest BLOB NOT NULL CHECK(typeof(digest)='blob' AND length(digest)=32),PRIMARY KEY(operation,step));
CREATE TABLE ext_wallet_submission_meta(id INTEGER PRIMARY KEY CHECK(id=1),identity BLOB NOT NULL CHECK(typeof(identity)='blob' AND length(identity)=32),retry_epoch INTEGER NOT NULL CHECK(retry_epoch>=0),position INTEGER NOT NULL CHECK(position>=0));
CREATE TABLE ext_wallet_submission(operation BLOB NOT NULL,step INTEGER NOT NULL,consent TEXT CHECK(consent IS NULL OR (json_valid(consent) AND length(consent)<=4096)),max_attempts INTEGER CHECK(max_attempts>0 AND max_attempts<=9007199254740991),min_interval INTEGER CHECK(min_interval>0 AND min_interval<=9007199254740991),automatic_count INTEGER NOT NULL DEFAULT 0 CHECK(automatic_count>=0),last_start INTEGER,next_eligible INTEGER,observation TEXT CHECK(observation IS NULL OR (json_valid(observation) AND length(observation)<=8192)),observation_sequence INTEGER NOT NULL DEFAULT 0 CHECK(observation_sequence>=0),used_observation INTEGER NOT NULL DEFAULT 0 CHECK(used_observation>=0),PRIMARY KEY(operation,step),FOREIGN KEY(operation,step) REFERENCES ext_wallet_finalized(operation,step));
CREATE TABLE ext_wallet_attempts(sequence INTEGER PRIMARY KEY CHECK(sequence>0),attempt BLOB NOT NULL UNIQUE CHECK(typeof(attempt)='blob' AND length(attempt)=32),operation BLOB NOT NULL,step INTEGER NOT NULL,automatic INTEGER NOT NULL CHECK(automatic IN (0,1)),source TEXT NOT NULL CHECK(length(source)>0 AND length(source)<=256),started INTEGER NOT NULL CHECK(started>=0 AND started<=8640000000000000),completed INTEGER CHECK(completed IS NULL OR (completed>=0 AND completed<=8640000000000000)),outcome TEXT NOT NULL CHECK(outcome IN ('started','acknowledged','rejected','unknown')),diagnostic TEXT CHECK(diagnostic IS NULL OR length(diagnostic)<=64),FOREIGN KEY(operation,step) REFERENCES ext_wallet_submission(operation,step));
CREATE TABLE ext_wallet_abandoned(operation BLOB PRIMARY KEY NOT NULL REFERENCES ext_wallet_proposals(operation) CHECK(typeof(operation)='blob' AND length(operation)=32));
INSERT INTO "ext_wallet_storage"(_rowid_,"id","version","parameters","genesis") VALUES(1,1,1,X'7b22656e636f64696e67223a2272656774657374222c224f76657277696e746572223a31302c225361706c696e67223a32302c22426c6f73736f6d223a33302c224865617274776f6f64223a34302c2243616e6f7079223a35302c224e7535223a36302c224e7536223a37302c224e75365f31223a38302c224e75365f32223a39302c224e75365f33223a3130307d',X'0303030303030303030303030303030303030303030303030303030303030303');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(1,X'bc4f5e57d6004b6c990fb3538f0bfce1');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(2,X'be57ef3b388e42ea97e2678dafcf9754');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(3,X'd956978c9c874d6e815dfb8f088d094c');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(4,X'a2e0ed2e8852475eb0a4f154b15b9dbe');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(5,X'761884d630d844efb2040b82551c4ca1');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(6,X'0ddbe561825942129ab766fdc4a74e1d');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(7,X'282fad2e83724ca08bed71821320909f');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(8,X'2aa4d24f51aa4a4c8d9be5b8a762865f');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(9,X'bdcdcedc7b294f1c830735f937f0d32a');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(10,X'7da6489de83546578be5f512bcce6cbf');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(11,X'3a6487f7e06842bb9d126bb8dbe6da00');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(12,X'7029b90465574aa19da56904b65d2ba5');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(13,X'aa0a4168b41b44c5a47dc4c66603cfab');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(14,X'b3e21434286f41f38d7144cce968ab2b');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(15,X'b8fe51124365473c8b422b07c0f0adaf');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(16,X'dba47c8613b5460194b20cde0abe1e45');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(17,X'eeec0d0dfee042318c685f3a7c7c2245');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(18,X'fa934bdc97b649808a83b2cb1ac465fd');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(19,X'c5bf7f71229741ff89e175e07c4e8838');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(20,X'ee89ed2bc1c2421e9e98c1e3e54a7fc2');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(21,X'6d02ec7687204cc6b646c4e2ce69221c');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(22,X'07610aacb0e34ba8aaa6cda606f0fd7b');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(23,X'e2d71ac56a444c6ba9a06d0a79d355f1');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(24,X'51d7a273aa194109932580e4a5545048');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(25,X'3a2562b3f17446a1aa8c1d122ca2e884');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(26,X'0e1d42741f8e44e2909d689a4bc2967b');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(27,X'604349c75ce54768bea612d106ccda93');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(28,X'fec02b6139884b4f969998977fac9e7f');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(29,X'156d8c8f21734b5989b675697d5a2103');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(30,X'9fa43ce0a38745d1be0357a3edc76d01');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(31,X'6d36656d533b4b65ae91dcb95c4ad289');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(32,X'cccc623f324343c7b884ceef25149e04');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(33,X'7f2fd1b318724b9088ba7d02b470090f');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(34,X'c41dfc0ee8704859be47d2f572f5ca73');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(35,X'702cf97b83954edcb5845c9f87f0ef35');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(36,X'b951587c34fd4f02a31305ff7adb6268');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(37,X'547331735f3c4870831ea48a4a93b1d7');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(38,X'ab1be47edbfd439a876a55a7e4a0ea0b');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(39,X'4e68277f6269467e9437f3853cc4a41f');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(40,X'9ffe82d43bf5459a9a217affd9e88e95');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(41,X'254d4f20f0f6463580ed9d52c536d5df');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(42,X'50fd092d97b944cfade986b526e4cd50');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(43,X'894574e0663e401a8426820b1f75149a');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(44,X'07770bfdc54940699e05822458f81cc4');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(45,X'1f5420e3f8a04afda9e5e20fc6fae271');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(46,X'6492556765ae495eb6cfd5f56e99e422');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(47,X'2aa44e8ee8a747608de4501956c969ac');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(48,X'dc0d6c91b3db429e9a7bd671cc19656e');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(49,X'a6ef40c7050a43c6a4e22f034168c979');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(50,X'97ac36a9196f4dd9993d722bde95bebc');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(51,X'856ecde7c67047c19345b80ba5b12c4f');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(52,X'cc104d0d54d64e079404202676561d94');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(53,X'7b2f6a419c3d4e588a172f6b9d0c4e11');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(54,X'1ab3caf9ef1e482c93a3a3f1080038df');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(55,X'd334a9fab9dc46bd9b311fba6aa47f55');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(56,X'62032f4a88b5454da59110f3d4c4d2b7');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(57,X'a1d4a28c75824457b0f4d3f297b62a71');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(58,X'd7ab0ab214874cb7ba7472ece5fdba2f');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(59,X'835d61e15b884f4492b3746fb9173360');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(60,X'0a35a9e46c1d4f7a9c0251b8de4f7c33');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(61,X'6f2b1c849a3d4e50b7c62d9f1a4e83b7');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(62,X'cf147152694f47e88c05c6dd853ac329');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(63,X'dab89587cd0543b0a5b58cb64a702791');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(64,X'b6f3d060803a4b17aecd6a02d9cb2249');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(65,X'772a06323d0e4dffb1f8c64863eefaaa');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(66,X'944f8a1ebdfa4d5290ca663dee8efc62');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(67,X'3d4f12d63da94aceac65a0dd0a7adc32');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(68,X'47c0e9c22eda4b9cbe1563c636c0e1c7');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(69,X'93278b0f77fe473cb88e7f285da38dd3');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(70,X'8f290af0eb5a4f1e88d43550fc0ff911');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(71,X'b7c4e2a19d3f4e8ba6c51f0e8d7c6b5a');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(72,X'9302bbcf425a426b9074084d626e45bd');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(73,X'88cad11149144382a78fd85bb3507c5c');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(74,X'935cd43609fd4f4fa808260ee399cb21');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(75,X'a03b0d6a60854859ae77bce948345214');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(76,X'0eaf99b94db74d0bb0bd00a9a6bbd8cf');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(77,X'cbf88891ba834329a798c986649d77e8');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(78,X'5775610295834af5b4115eead49fc9f0');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(79,X'c5b63b3b81904d0fb2173921d7aac225');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(80,X'2eed2da721764d729461c9ae27491b0a');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(81,X'f2d02e57b25a4d1484cedb2153fc66d3');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(82,X'31eeaa720c174e22b8023f8161d6accd');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(83,X'6ad71499aa45439d8b4b3f7cff9c0017');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(84,X'96bc0e7251cf4cdbb11f85a460db37ab');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(85,X'3d1c7a528e0b4f6d9a475be2c0f19e84');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(86,X'8f4c321004e149eb9de2d713ee0a8426');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(87,X'73d751a3dbdc461a9154e061903aae4f');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(88,X'e5339f96a98a4047827428efdb9107ce');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(89,X'c7129551bd3646ca9a98f772ca01ca21');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(90,X'c8583dab3a2e4aec84082a11862fd44a');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(91,X'199336a4731c48ec954fa3645adf8430');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(92,X'81feabea30de4ddfa967a78dba4289df');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(93,X'da0fa267f2a74ff68903a9c65dd0a0a6');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(94,X'3b3811d4cab44992b277439caae8ee7f');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(95,X'a227d5e874f44d3baa5539b5ba0de900');
INSERT INTO "schemer_migrations"(_rowid_,"id") VALUES(96,X'97b8f7df62e1422188787f3d608e063c');
INSERT INTO "blocks"(_rowid_,"height","hash","time","sapling_tree","sapling_commitment_tree_size","orchard_commitment_tree_size","sapling_output_count","orchard_action_count","ironwood_commitment_tree_size","ironwood_action_count") VALUES(39999,39999,X'0909090909090909090909090909090909090909090909090909090909090909',2,X'00',1,1,1,1,1,1);
INSERT INTO "blocks"(_rowid_,"height","hash","time","sapling_tree","sapling_commitment_tree_size","orchard_commitment_tree_size","sapling_output_count","orchard_action_count","ironwood_commitment_tree_size","ironwood_action_count") VALUES(40000,40000,X'0808080808080808080808080808080808080808080808080808080808080808',2,X'00',1,1,0,0,1,0);
INSERT INTO "sapling_tree_shards"(_rowid_,"shard_index","subtree_end_height","root_hash","shard_data","contains_marked") VALUES(0,0,NULL,NULL,X'01020002000200020002000200020002000200020002000200020002000200020001fd0e937c8b9144ec0f965f22ecc79b203ed5467022537824e9e3b5a8b12269050300000000000000000000000000000000',NULL);
INSERT INTO "sapling_tree_cap"(_rowid_,"cap_id","cap_data") VALUES(0,0,X'0102000200020002000200020002000200020002000200020002000200020002000000000000000000000000000000000000');
INSERT INTO "sapling_tree_checkpoints"(_rowid_,"checkpoint_id","position") VALUES(39998,39998,NULL);
INSERT INTO "sapling_tree_checkpoints"(_rowid_,"checkpoint_id","position") VALUES(39999,39999,0);
INSERT INTO "scan_queue"(_rowid_,"block_range_start","block_range_end","priority") VALUES(1,20,39999,0);
INSERT INTO "scan_queue"(_rowid_,"block_range_start","block_range_end","priority") VALUES(2,39999,40001,10);
INSERT INTO "orchard_tree_shards"(_rowid_,"shard_index","subtree_end_height","root_hash","shard_data","contains_marked") VALUES(0,0,NULL,NULL,X'010200020002000200020002000200020002000200020002000200020002000200010e64b1a384be9f763abb7592e0c2b3b0a20180a737376c0e4d6154392c83c6330300000000000000000000000000000000',NULL);
INSERT INTO "orchard_tree_checkpoints"(_rowid_,"checkpoint_id","position") VALUES(39998,39998,NULL);
INSERT INTO "orchard_tree_checkpoints"(_rowid_,"checkpoint_id","position") VALUES(39999,39999,0);
INSERT INTO "tx_locator_map"(_rowid_,"block_height","tx_index","txid") VALUES(1,39999,1,X'0909090909090909090909090909090909090909090909090909090909090909');
INSERT INTO "nullifier_map"(_rowid_,"spend_pool","nf","block_height","tx_index") VALUES(1,3,X'0000000000000000000000000000000000000000000000000000000000000000',39999,1);
INSERT INTO "nullifier_map"(_rowid_,"spend_pool","nf","block_height","tx_index") VALUES(2,4,X'0000000000000000000000000000000000000000000000000000000000000000',39999,1);
INSERT INTO "transactions"(_rowid_,"id_tx","txid","created","block","mined_height","tx_index","expiry_height","raw","fee","target_height","min_observed_height","confirmed_unmined_at_height","trust_status","zip318_kind") VALUES(1,1,X'0909090909090909090909090909090909090909090909090909090909090909',NULL,39999,39999,1,NULL,NULL,NULL,NULL,39999,NULL,NULL,0);
INSERT INTO "transactions"(_rowid_,"id_tx","txid","created","block","mined_height","tx_index","expiry_height","raw","fee","target_height","min_observed_height","confirmed_unmined_at_height","trust_status","zip318_kind") VALUES(2,2,X'bd3ff69681a89e714435f1c87fb5eba6a4c3d0a965f4e5e70209a85a0dc8a60b','2026-12-13 06:17:54.661184829+00:00',NULL,NULL,NULL,40041,X'0600008098b684d85b16a53700000000699c0000000110270000000000001976a9144c2e2bf28069045a8eb627c839ff2306b73bba3088ac0178d88a2d28e419bed54b0c0f01146f0390cd4d67069a462363c73addda3df0b9600a564e581e06ee484baa4ebdd2c921d9f47d0b308704a3711e0cb100090fdbb771333432e1ab571fb1ed171e13f2bba70822ce72c7043a850ce40cfcaa735c021502f5fafecf6efc500c5a283782369cf943450f7c7b592abbb85c430bb11726a047a006600f8da40dd210ff1e909686e956fc42c6c7e2a28359d66435f1740a3b2fe0ac5bca31db0ffb99ac5a6e1d587e3dd2f75561d50d1fa5bf75930defbadc01ef4abb92ae07ec1c327d7cad36bd66ba7be9655460dbb22ef6db6483fbf8c8b90cffb88dc7f6095294d67cf2e4ac05cf6d03478f8ba847e9a06d4054954b8164a1b00589b1a6c6b75a6128fd575de8e28cb171ac7af7d4d5c9e6386be341c91a396f7a7c5ae571536692f866651163c6a6f0fc3e3bfc09dc5dd0b2044c43a8112f5ec553071a438c37cb8da805454ad74e48b3bc08c01bd9ea9cb8aeb277daf4846b4f1f405e4707bb4ebfc1e19d8d039226b78fe206a152d81cb625226aef89d813590b27121fde36efee92ff38d0a5b67319b700073130c9bb2bf04799e0ab6e09149912941c04074d73dd28e150ae0ab6cd0db2200cd61994629841159f9c445a0868478b14f542cbe3a1cfb78ad8c7260d634cf32c578295737bd239a4a2ae761ffac1cf61cb50897b22cb4ea4a949341e8781d91fcf52e20335b8686c85deac86b1126970903e1702b4ae677ed1466916618b01d803359e0b8ab0f0a83bf9df68d13860c383004dc88ecf56cf1ff095435071eef8cf549cae3112708fb6dc0f877a7f2561b76a414d52e6bc76e73495d6754d71dc0a82ce1bb032a994b407a856af5fdb92d656672e4f688a30bad2e362b4f31ea1b4c994f5bf2d3898bf81c34bd0826313c71d8113ac88ce067648278086ff7a096d3bc72ab7a37cff0a9d6e7e60c16d69d37edbe42f6559e63a657967192172af931c420ae1f35a73ed3f46792a445e780f0f21c9ed0f80dabbf722a0bf0a8f83d7eca336652030a80d30c37f5acbc91e1cff43a6452625abf4a8cb89c44b816cea84d5772975254e9ec1401209fe7fcccda8b408767f0c0fb6b7c6674f9fbd4ea0ca658eb931cbbab8956d5c0d1d75bdd181f2f546ea14108d7ed9d1050719bbd713eea48232dbc15f08df9fce1422fe7411386e6ed2cef42359546a2fd04085abe5770e8a05808cdeaa34fbf31b72d5924895e98852a58079efd7d18bc4110f2d9c306eb62da92ff6a1a2fb7a6d8450e255d6de445095b5c3735b91239cf9b46f6f5c3817ca1582d023a5d8d56488a03a399f892f773d7903c09813f59bdeeb550c04cb63ccbc24ce1802b21b5bd45bd598cd7ea88022af9bebd5dd79a02746cd15ced9a2c3ab8202ba5a556950df3c989cd8cd08e8ef6af5af1e23c5662a656ba687626c6f85d5686a6a13bf44e9e15f58fd4fa0d777adaa83fd8f996caa84f7ee2ed7227d524e9999bb9b66ef548e4ad70461fe91ddc1ec8ca85c905ade2ba5ed52f4b0712fbcd7081deeddf8f5cbac0d246af48d8a9a42b18dbb8dffd1343b994596aef39ba416bd26ab2d1fa31a087f877cdb69898bdf1a2f2889b123aa2b7cfe41d522ae8476a7784b3af1fa7b641abcba5eebf3a4614970d2ccfcd7ca89345b682e5e18a4d11b3dd0a1ab6473a4c257a5f90b628082743759e916358635bbd5861fb48442ba11e4121a18059f42c0e5343a5a96ad176ae757d80ceeb1c46e3ec4090b3aab3faf125d7b9d4d4b9ae155c25c4ba0f329cd684f2981d72afdaa578e9589cf68de1b67ed6c13407456472dc5f06a1ffc48ed0d705acea0bbec76e14a139a82d069dc786758a40c683a5a1cd56f53c3a55f4e496c06412b0725581df16d61a4932335aad6a6c476e2f49ba74209d08c66b5f2a82c5812c11906561dc3d0593db85df74f66532b776bb2598a329a7cd8d4ec5ceca254bad23a414313f88d8b9f820d3e067955e2f1fb892f3e3195139c70b352310725a0d42621d217c1f85a285c03f5d3eb0e21e737dee04d9e6bfb7c2c49b97a08b6dc596cbbf2c6a8ca20674dc8df24fabd77efeec9714028df7cdba57ffd0233dde072ef1caee68d0992c2ffc9d2c274c9947c1106e2afd4422c79fd3595986e0dbebf49addc7044c3e19f1477e32c5c1d809df013734f67b4268b8d4dd60f82a991bc670d458ed8a15ea17e725cbe49456d7a9d7042b56f108e1d01bda64ee324658e86966a9c0ee69f80d9eafd05ad8a3c73a86100000000000033e4557819b67a889571641d3171f02ae744fb3cdaaa3bb6851478bc33b90d6da20baf55606e1d499abf6aa00aac2c494e5fdc407b72833333e9cc8a7f2e65a0de5cd053f95f351a6e54adc9488c4305a87e7761fde631b4c43e7842de5c352abfce177665c79fdcdfc0a9938523682fff7b07492f4e4f16a58c831d29d2c03709aff52f8622ddbc6005253a20d8295e9f8d66ac3d20f247a6a0999417376cc1f737e3e75326f53878ce91992ffcfb1c81fd1a006dfa797edf9b6d350d33a45e18ad3d89d27b3ffdbce68cf69e1997aee598c06922d2a26858db821eae4e057feebebe22cb4a4fc21807a5c4a7abe412d0038c23bdfeef922b2bc26b7f9f6f27164b098ea06df7c60e28cd18346b4fb66ca9e23c6118b3258975c9e1a1f67c079756555d15c6e016e104b9fe8ad0d41f06db6b3ce27e048cba94c09a4522b53323e657f6be69bebf70b27b8ae0b03e9c8de1d2ca97d2c9e0de80989a7e5a6f4c62f26966a3d3108304ddee2b33de9ee5c0f2ab17583ec66a6836745c2016832c0a615735e4029a951399d3e13e8c2d74981d2a31767f6fa77ff4740979431615507e08f4f4cddba35ef643e10801257bab96be53ba755804dd4bb49621e1689afc02d7997ef52ae85dd22d7d74149e03c29690424daeba81a807d39563e27d5f899cda334d3a46cd2b8c7ecbf291439e715cd7ca150d256224df8b11e48a6dd81296e5086661aef59b6f5ae9afb36b9eb576129e74723fdf288eb8fd0ea799f93a9a0ca04a332dabc69dfeed9ae16a48d6b9117a1a5a24568a330bc08b471bee0f39d9470fbfdbb48e6ce70f80a32854de5782d3e6ea4de11e83ffdd3b1e65509b5ac3884995d51368271dfe5d7b753a8e574689b3c543a397fb04f961201fd61757bd09b5007bbc080371a5d323dfb11a4603cb7ba65643d42e3d20963a0c67433d9104a359233fd00ddf8a72c72e2a15149b14283a7bf201bf594153a0a6e8443b4371f7e91176078faf1d53330dec4d3c996fc67d6d768014893c6156230d0000',15000,40001,40000,NULL,NULL,0);
INSERT INTO "sapling_received_notes"(_rowid_,"id","transaction_id","output_index","account_id","diversifier","value","rcm","nf","is_change","memo","commitment_tree_position","recipient_key_scope","address_id","witness_stabilized","lock_expiry_height","lock_owner") VALUES(1,1,1,0,1,X'9160a7b439d2ac37cae964',50000,X'7b198a3b7628213b7257d7f5f18daf5d3ec67a06c4d8616389583d7778e80207',X'600a564e581e06ee484baa4ebdd2c921d9f47d0b308704a3711e0cb100090fdb',0,NULL,0,0,1,0,NULL,NULL);
INSERT INTO "sapling_received_notes"(_rowid_,"id","transaction_id","output_index","account_id","diversifier","value","rcm","nf","is_change","memo","commitment_tree_position","recipient_key_scope","address_id","witness_stabilized","lock_expiry_height","lock_owner") VALUES(2,2,2,1,1,X'96ede6e4856c3ce9861555',15000,X'c40369ca9eb1910d8b8cb5834623353e2a7063717c39233a9972f020a0506505',NULL,1,X'f6',NULL,1,NULL,0,NULL,NULL);
INSERT INTO "sapling_received_note_spends"(_rowid_,"sapling_received_note_id","transaction_id") VALUES(1,1,2);
INSERT INTO "orchard_received_notes"(_rowid_,"id","transaction_id","action_index","account_id","diversifier","value","rho","rseed","nf","is_change","memo","commitment_tree_position","recipient_key_scope","address_id","witness_stabilized","note_version","lock_expiry_height","lock_owner") VALUES(1,1,1,0,1,X'5b2e1cabe31cdfd90bd91f',60000,X'0000000000000000000000000000000000000000000000000000000000000000',X'2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b',X'7d9d673622f889530d2f24f7a438f4840c928003cb599cfd68b672e3cc4e2e2d',0,NULL,0,0,2,0,2,NULL,NULL);
INSERT INTO "transparent_received_outputs"(_rowid_,"id","transaction_id","output_index","account_id","address","script","value_zat","max_observed_unspent_height","address_id","lock_expiry_height","lock_owner") VALUES(1,1,2,0,1,'tmGf9zpCKEuyJqLcxX1kt4GdS4d5fMoLkyj',X'76a9144c2e2bf28069045a8eb627c839ff2306b73bba3088ac',10000,40000,3,NULL,NULL);
INSERT INTO "sent_notes"(_rowid_,"id","transaction_id","output_pool","output_index","from_account_id","to_address","to_account_id","value","memo") VALUES(1,1,2,2,0,1,'uregtest1j3s0805245t36allwnwmvze24jfqca0fr4vsgqan74s9m5n6g8jq9p799sx80l84rjd4gk73ppy73tuj6x5c7wgt0mj26l26tc4nhg7d',NULL,10000,X'f6');
INSERT INTO "sent_notes"(_rowid_,"id","transaction_id","output_pool","output_index","from_account_id","to_address","to_account_id","value","memo") VALUES(2,2,2,2,1,1,NULL,1,15000,X'f6');
INSERT INTO "sent_notes"(_rowid_,"id","transaction_id","output_pool","output_index","from_account_id","to_address","to_account_id","value","memo") VALUES(3,3,2,0,0,1,'tmGf9zpCKEuyJqLcxX1kt4GdS4d5fMoLkyj',NULL,10000,NULL);
INSERT INTO "ironwood_tree_shards"(_rowid_,"shard_index","subtree_end_height","root_hash","shard_data","contains_marked") VALUES(0,0,NULL,NULL,X'01020002000200020002000200020002000200020002000200020002000200020001bbb7a4cacbf542e443d445342d4b64d6395d3a70289a7e2757a422d99248793c0300000000000000000000000000000000',NULL);
INSERT INTO "ironwood_tree_checkpoints"(_rowid_,"checkpoint_id","position") VALUES(39998,39998,NULL);
INSERT INTO "ironwood_tree_checkpoints"(_rowid_,"checkpoint_id","position") VALUES(39999,39999,0);
INSERT INTO "ironwood_received_notes"(_rowid_,"id","transaction_id","action_index","account_id","diversifier","value","rho","rseed","nf","is_change","memo","commitment_tree_position","recipient_key_scope","address_id","witness_stabilized","note_version","lock_expiry_height","lock_owner","ephemeral_key","compact_ciphertext","one_time_key_id") VALUES(1,1,1,0,1,X'5b2e1cabe31cdfd90bd91f',60000,X'0000000000000000000000000000000000000000000000000000000000000000',X'2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b',X'd3297e5de355c671164c440efea288b394b319b1b76250ad24e9308e34a9883c',0,NULL,0,0,2,0,3,NULL,NULL,X'c298d6c077424f8aa52ae87b537e08cc7d4d3d84886edc9bdcd5dae95d71d531',X'679d1c59bed22ff95f65c5f3c57623e967420dd1b2660e80d5245e58d96579c123cce1c194dc5ffb8fd5eea9a988ed0a6f91eca3',NULL);
INSERT INTO "tx_retrieval_queue"(_rowid_,"txid","query_type","dependent_transaction_id","policy_generation","reconfirm_mined") VALUES(1,X'0909090909090909090909090909090909090909090909090909090909090909',1,NULL,0,0);
INSERT INTO "addresses"(_rowid_,"id","account_id","key_scope","diversifier_index_be","address","transparent_child_index","cached_transparent_receiver_address","exposed_at_height","receiver_flags","transparent_receiver_next_check_time","imported_transparent_receiver_pubkey","imported_transparent_receiver_script") VALUES(1,1,1,0,X'0000000000000000000001','uregtest1cjtspq0p660zrmhwn8uhzugwpxwyxh3g0yznk885y808v34flmv4fzvdrx5ztsk480lrfkzmx7v0hlhttvtqhdyvc9wwq2qtk84nq20qr3qxtpmcy3tmk6365ey3e5hc48zq3g6spcqlx28j9xzq4lkmhl8d2zt99svv8vtdm9qx3lgn69xjpgwpp605tqffvaygl9kzhcc8ckt306k',1,'tmV1zYhR2xisn6VWdCNKHpeD4S7L1U1nPH6',39999,13,NULL,NULL,NULL);
INSERT INTO "addresses"(_rowid_,"id","account_id","key_scope","diversifier_index_be","address","transparent_child_index","cached_transparent_receiver_address","exposed_at_height","receiver_flags","transparent_receiver_next_check_time","imported_transparent_receiver_pubkey","imported_transparent_receiver_script") VALUES(2,2,1,0,X'0000000000000000000000','uregtest13yfu3x36vstkkpstdne5hd8fmf0fqgu4m90tcywklyeugnrtdmjs6nke0sy786x5wkfa8rff8gxhqf5ajwfym96xnd7mny35q2rzlvfn93m58ysete65k93qshch3rgl0ptk25ct85s',0,'tmF1xjfhsSzhy55dmhorzTnKjtHhZmPKzts',39999,9,NULL,NULL,NULL);
INSERT INTO "addresses"(_rowid_,"id","account_id","key_scope","diversifier_index_be","address","transparent_child_index","cached_transparent_receiver_address","exposed_at_height","receiver_flags","transparent_receiver_next_check_time","imported_transparent_receiver_pubkey","imported_transparent_receiver_script") VALUES(3,3,1,0,X'0000000000000000000002','uregtest1ycjrnf0w0l6lq94zt0djdv6rvw0f337zdvqqcm8xypugx0qus9f68schza2avm82uwkwsn5qg00k7ufrt504la83dgr3h6g7ctw9hyz380t6pv3rv9lqv4l4g35sqmvvdsge2hmc4k5dscuwgxz5zwjykftfzy6c9f80pnakuqvccd078vjrvctldvh9xhtl8rgr7w8nscm2wqzlycz',2,'tmGf9zpCKEuyJqLcxX1kt4GdS4d5fMoLkyj',40000,13,NULL,NULL,NULL);
INSERT INTO "addresses"(_rowid_,"id","account_id","key_scope","diversifier_index_be","address","transparent_child_index","cached_transparent_receiver_address","exposed_at_height","receiver_flags","transparent_receiver_next_check_time","imported_transparent_receiver_pubkey","imported_transparent_receiver_script") VALUES(4,4,1,0,X'0000000000000000000003','uregtest1eljstvcz5y2kh2cuw34rjs7q48r78efer3hzck4ersalpv63220556plr0fc46ucgpg6x270j2m9m9ahssp6sp6ennv9zztnu4vrw9nx9srem0uk95m8777u5mlcmrjyhpd5yaljv0dnkhkgp7l8lt2gpt7q6tgtvfs0wz8yyt85m4rtcs28aq6hfchmvf0vhvlgp40l0x70v7nmm8z',3,'tmJhSkcXb1asmnz5rGFs8BiByZBLMGRW1SK',NULL,13,NULL,NULL,NULL);
INSERT INTO "addresses"(_rowid_,"id","account_id","key_scope","diversifier_index_be","address","transparent_child_index","cached_transparent_receiver_address","exposed_at_height","receiver_flags","transparent_receiver_next_check_time","imported_transparent_receiver_pubkey","imported_transparent_receiver_script") VALUES(5,5,1,0,X'0000000000000000000004','uregtest1f5695f26kk28s87lnll68uwetztuputrdmd60rjrr8kgvn3sg5rnpd9ten775x6g2cpfs6sx5hzvmq6vvrpj2fvrw7fytfkawqt33ycpa0g3j0745mk5gw30vhvps9sjpjuxrdj7qgjfkl4klcl6rz9l20v32wtyv9vh9jeh579dlv82ntgd89epntqmwpllgrhcp8dy0rlv20sf4sn',4,'tmWNkqCQQqBq1Gny52CDapMnxznaS86xw7D',NULL,13,NULL,NULL,NULL);
INSERT INTO "addresses"(_rowid_,"id","account_id","key_scope","diversifier_index_be","address","transparent_child_index","cached_transparent_receiver_address","exposed_at_height","receiver_flags","transparent_receiver_next_check_time","imported_transparent_receiver_pubkey","imported_transparent_receiver_script") VALUES(6,6,1,0,X'0000000000000000000005','uregtest1kejg7vdqssw6m7f62nrthc2jcvlf85grhkh4kja0ek7te3yvvy83pf2ypejghjz4ye0q4nyzq0dtzg8le087jtsnwsa7q0fmymeuz4hzymvlt2w8jhuxp5rzx092rpzxr0qmxmhu5ua5jjr54z438ky5vh97g4ket6yn46k42l9smevt2w4y09lyws43w9nkxz0gtvfyrmscxpnh595',5,'tmQi5VahyPXfYSAZheVmGp4vsyzkahFWPar',NULL,13,NULL,NULL,NULL);
INSERT INTO "addresses"(_rowid_,"id","account_id","key_scope","diversifier_index_be","address","transparent_child_index","cached_transparent_receiver_address","exposed_at_height","receiver_flags","transparent_receiver_next_check_time","imported_transparent_receiver_pubkey","imported_transparent_receiver_script") VALUES(7,7,1,0,X'0000000000000000000006','uregtest1qcthe0hd9f25v7tcvup07fdtptqkgdgclwe8zt5kh3fwvugsj97vjkpfd9cfun0z36wj92320ddhwrsrk79fupu8mwuq5gdas8ewy97tevhehj4p57njmg0zkzpmtz8k7amv7fp7pfr',6,'tmPes4HjZnueiwUVNJJ7sVgG2EJoKRchXso',NULL,9,NULL,NULL,NULL);
INSERT INTO "addresses"(_rowid_,"id","account_id","key_scope","diversifier_index_be","address","transparent_child_index","cached_transparent_receiver_address","exposed_at_height","receiver_flags","transparent_receiver_next_check_time","imported_transparent_receiver_pubkey","imported_transparent_receiver_script") VALUES(8,8,1,0,X'0000000000000000000007','uregtest19wskc9ktpzccjhglc9whr6eq53nuaxenpdmgqkcwxhp6wgvudjm9x5h30ppnj36ftx5c7g7v0rjyy2jzed2yp86nzjkg2um33ktwgylhrpuejm6e5hu9dgsz7svj6vhf9h2jqxpueq2',7,'tmRqJbF9S82wtstdEX2YG1Xsm4chT4RaL5S',NULL,9,NULL,NULL,NULL);
INSERT INTO "addresses"(_rowid_,"id","account_id","key_scope","diversifier_index_be","address","transparent_child_index","cached_transparent_receiver_address","exposed_at_height","receiver_flags","transparent_receiver_next_check_time","imported_transparent_receiver_pubkey","imported_transparent_receiver_script") VALUES(9,9,1,0,X'0000000000000000000008','uregtest1k59tl9x80pnwx3umnup3jw9azpfqmd6ltyr82s0vd8hk4palxwaf98m7c4qhjxzlv52xepr5tvhrrhdzea7txq79uf26w82mwclqslpurx6nueyzfg0p0pvpf3ulnqpsv5xdjpa9gue',8,'tmDAaGEuRM3rj7CeNLagyQ9jPTKfxFZxaY4',NULL,9,NULL,NULL,NULL);
INSERT INTO "addresses"(_rowid_,"id","account_id","key_scope","diversifier_index_be","address","transparent_child_index","cached_transparent_receiver_address","exposed_at_height","receiver_flags","transparent_receiver_next_check_time","imported_transparent_receiver_pubkey","imported_transparent_receiver_script") VALUES(10,10,1,0,X'0000000000000000000009','uregtest1xg4kw7jpgcvr36d2edhe9k64qm0cz2llpnzdptandlg4smys6yxs8jm58cesm9em458d72xtd8yr4p8a2f0jptvgkshzlskpekwj26nxfj5tp9xdt68ualsutnmud445ch85sgxam57',9,'tmGkLYEb2bhSa8mnekQN477nCXbArcrVfpv',NULL,9,NULL,NULL,NULL);
INSERT INTO "addresses"(_rowid_,"id","account_id","key_scope","diversifier_index_be","address","transparent_child_index","cached_transparent_receiver_address","exposed_at_height","receiver_flags","transparent_receiver_next_check_time","imported_transparent_receiver_pubkey","imported_transparent_receiver_script") VALUES(11,11,1,1,X'0000000000000000000000','tmCLBk7PEpXGjfbrwHskM4iBCLsL3sPHsLn',0,'tmCLBk7PEpXGjfbrwHskM4iBCLsL3sPHsLn',NULL,1,NULL,NULL,NULL);
INSERT INTO "addresses"(_rowid_,"id","account_id","key_scope","diversifier_index_be","address","transparent_child_index","cached_transparent_receiver_address","exposed_at_height","receiver_flags","transparent_receiver_next_check_time","imported_transparent_receiver_pubkey","imported_transparent_receiver_script") VALUES(12,12,1,1,X'0000000000000000000001','tmULghYvXfzu1649rVFxptKYYbPUycwWxce',1,'tmULghYvXfzu1649rVFxptKYYbPUycwWxce',NULL,1,NULL,NULL,NULL);
INSERT INTO "addresses"(_rowid_,"id","account_id","key_scope","diversifier_index_be","address","transparent_child_index","cached_transparent_receiver_address","exposed_at_height","receiver_flags","transparent_receiver_next_check_time","imported_transparent_receiver_pubkey","imported_transparent_receiver_script") VALUES(13,13,1,1,X'0000000000000000000002','tmGy6tFNbZjz7C8sUretJEFgqJNsdFWdD8J',2,'tmGy6tFNbZjz7C8sUretJEFgqJNsdFWdD8J',NULL,1,NULL,NULL,NULL);
INSERT INTO "addresses"(_rowid_,"id","account_id","key_scope","diversifier_index_be","address","transparent_child_index","cached_transparent_receiver_address","exposed_at_height","receiver_flags","transparent_receiver_next_check_time","imported_transparent_receiver_pubkey","imported_transparent_receiver_script") VALUES(14,14,1,1,X'0000000000000000000003','tmSP6PkGnmXEiJspiZ9u7YHGhayz1hgiVXN',3,'tmSP6PkGnmXEiJspiZ9u7YHGhayz1hgiVXN',NULL,1,NULL,NULL,NULL);
INSERT INTO "addresses"(_rowid_,"id","account_id","key_scope","diversifier_index_be","address","transparent_child_index","cached_transparent_receiver_address","exposed_at_height","receiver_flags","transparent_receiver_next_check_time","imported_transparent_receiver_pubkey","imported_transparent_receiver_script") VALUES(15,15,1,1,X'0000000000000000000004','tmMZgYeDw2rBboiGjKVmn1egcBY5KCyvMtF',4,'tmMZgYeDw2rBboiGjKVmn1egcBY5KCyvMtF',NULL,1,NULL,NULL,NULL);
INSERT INTO "addresses"(_rowid_,"id","account_id","key_scope","diversifier_index_be","address","transparent_child_index","cached_transparent_receiver_address","exposed_at_height","receiver_flags","transparent_receiver_next_check_time","imported_transparent_receiver_pubkey","imported_transparent_receiver_script") VALUES(16,16,1,2,X'0000000000000000000000','tmP2iuq7xZNQfC24K6JmUPKpCfrfpaSKsRH',0,'tmP2iuq7xZNQfC24K6JmUPKpCfrfpaSKsRH',NULL,1,NULL,NULL,NULL);
INSERT INTO "addresses"(_rowid_,"id","account_id","key_scope","diversifier_index_be","address","transparent_child_index","cached_transparent_receiver_address","exposed_at_height","receiver_flags","transparent_receiver_next_check_time","imported_transparent_receiver_pubkey","imported_transparent_receiver_script") VALUES(17,17,1,2,X'0000000000000000000001','tmDfvdDLuvdKuYjErNJm2qTA2D4KP86Bdhf',1,'tmDfvdDLuvdKuYjErNJm2qTA2D4KP86Bdhf',NULL,1,NULL,NULL,NULL);
INSERT INTO "addresses"(_rowid_,"id","account_id","key_scope","diversifier_index_be","address","transparent_child_index","cached_transparent_receiver_address","exposed_at_height","receiver_flags","transparent_receiver_next_check_time","imported_transparent_receiver_pubkey","imported_transparent_receiver_script") VALUES(18,18,1,2,X'0000000000000000000002','tmFx1qmdBkVZeeNBCdiNVyqcdkAdZwAwC8t',2,'tmFx1qmdBkVZeeNBCdiNVyqcdkAdZwAwC8t',NULL,1,NULL,NULL,NULL);
INSERT INTO "addresses"(_rowid_,"id","account_id","key_scope","diversifier_index_be","address","transparent_child_index","cached_transparent_receiver_address","exposed_at_height","receiver_flags","transparent_receiver_next_check_time","imported_transparent_receiver_pubkey","imported_transparent_receiver_script") VALUES(19,19,1,2,X'0000000000000000000003','tmASqv9EVQgjqkq6TBcupQmakxcTjqCz3Rq',3,'tmASqv9EVQgjqkq6TBcupQmakxcTjqCz3Rq',NULL,1,NULL,NULL,NULL);
INSERT INTO "addresses"(_rowid_,"id","account_id","key_scope","diversifier_index_be","address","transparent_child_index","cached_transparent_receiver_address","exposed_at_height","receiver_flags","transparent_receiver_next_check_time","imported_transparent_receiver_pubkey","imported_transparent_receiver_script") VALUES(20,20,1,2,X'0000000000000000000004','tmQ6uWs4eFTXKreRf2P5hgV1psuCke7rawq',4,'tmQ6uWs4eFTXKreRf2P5hgV1psuCke7rawq',NULL,1,NULL,NULL,NULL);
INSERT INTO "addresses"(_rowid_,"id","account_id","key_scope","diversifier_index_be","address","transparent_child_index","cached_transparent_receiver_address","exposed_at_height","receiver_flags","transparent_receiver_next_check_time","imported_transparent_receiver_pubkey","imported_transparent_receiver_script") VALUES(21,21,1,2,X'0000000000000000000005','tmYufnmy5bHqb9cua1o9nVMh7ythnWvf1jU',5,'tmYufnmy5bHqb9cua1o9nVMh7ythnWvf1jU',NULL,1,NULL,NULL,NULL);
INSERT INTO "addresses"(_rowid_,"id","account_id","key_scope","diversifier_index_be","address","transparent_child_index","cached_transparent_receiver_address","exposed_at_height","receiver_flags","transparent_receiver_next_check_time","imported_transparent_receiver_pubkey","imported_transparent_receiver_script") VALUES(22,22,1,2,X'0000000000000000000006','tmXc3fh6NocqCnQae5Y7z1iT4QfmVRvd6Y2',6,'tmXc3fh6NocqCnQae5Y7z1iT4QfmVRvd6Y2',NULL,1,NULL,NULL,NULL);
INSERT INTO "addresses"(_rowid_,"id","account_id","key_scope","diversifier_index_be","address","transparent_child_index","cached_transparent_receiver_address","exposed_at_height","receiver_flags","transparent_receiver_next_check_time","imported_transparent_receiver_pubkey","imported_transparent_receiver_script") VALUES(23,23,1,2,X'0000000000000000000007','tmJNNqEQeiFUHqcsCp8xZHhTKCiRGJJQz5C',7,'tmJNNqEQeiFUHqcsCp8xZHhTKCiRGJJQz5C',NULL,1,NULL,NULL,NULL);
INSERT INTO "addresses"(_rowid_,"id","account_id","key_scope","diversifier_index_be","address","transparent_child_index","cached_transparent_receiver_address","exposed_at_height","receiver_flags","transparent_receiver_next_check_time","imported_transparent_receiver_pubkey","imported_transparent_receiver_script") VALUES(24,24,1,2,X'0000000000000000000008','tmDRvef6dGWWTGv56nxcThmHgB4Anwrcc6p',8,'tmDRvef6dGWWTGv56nxcThmHgB4Anwrcc6p',NULL,1,NULL,NULL,NULL);
INSERT INTO "addresses"(_rowid_,"id","account_id","key_scope","diversifier_index_be","address","transparent_child_index","cached_transparent_receiver_address","exposed_at_height","receiver_flags","transparent_receiver_next_check_time","imported_transparent_receiver_pubkey","imported_transparent_receiver_script") VALUES(25,25,1,2,X'0000000000000000000009','tmAypfXx28CgshmxPEUackPaAs4LiSgCPgH',9,'tmAypfXx28CgshmxPEUackPaAs4LiSgCPgH',NULL,1,NULL,NULL,NULL);
INSERT INTO "addresses"(_rowid_,"id","account_id","key_scope","diversifier_index_be","address","transparent_child_index","cached_transparent_receiver_address","exposed_at_height","receiver_flags","transparent_receiver_next_check_time","imported_transparent_receiver_pubkey","imported_transparent_receiver_script") VALUES(26,26,1,0,X'000000000000000000000a','uregtest149c6pfslvlpj7usul4jh33utez7atf6k4jqvpjlnl283wx29g4m276r43mwsvlpvpnwllvlnz6vafv7s9mljwtfgalgsge8lwcem9357emlqkdscj84ywq5q6ngukvw2tjkmd3dz02pht80stf2w3lk2knnls44ntcsq5nttkspc9839733au6lreckggs88dmr2fhvxqpwlx650jhu',10,'tmSEwQYGh3dzFu2boSfVeemmqHTjv4LMQFd',NULL,13,NULL,NULL,NULL);
INSERT INTO "addresses"(_rowid_,"id","account_id","key_scope","diversifier_index_be","address","transparent_child_index","cached_transparent_receiver_address","exposed_at_height","receiver_flags","transparent_receiver_next_check_time","imported_transparent_receiver_pubkey","imported_transparent_receiver_script") VALUES(27,27,1,0,X'000000000000000000000b','uregtest16magrad7n6efh6cl7xkvf3sl6m0cav5s9ges6aeglzpmcrst7utlkdtna8khgs09ym5540344d3d8sqy90l8pz2072m9wp0hsaduae9fx7swjjej7rc86ak5z3j9ssfsmqlp4symjpzqzhw6ypkzlkt0e0yjsy7scdwzfxutma7tzp3mh94w2shuc30t6mwnyv8q84fwulsgythj03s',11,'tmTUj4XinkTQbuvJrxH7gFz1Hdz3zEFL9aY',NULL,13,NULL,NULL,NULL);
INSERT INTO "addresses"(_rowid_,"id","account_id","key_scope","diversifier_index_be","address","transparent_child_index","cached_transparent_receiver_address","exposed_at_height","receiver_flags","transparent_receiver_next_check_time","imported_transparent_receiver_pubkey","imported_transparent_receiver_script") VALUES(28,28,1,0,X'00000000000001130b339f','uregtest1j3s0805245t36allwnwmvze24jfqca0fr4vsgqan74s9m5n6g8jq9p799sx80l84rjd4gk73ppy73tuj6x5c7wgt0mj26l26tc4nhg7d',NULL,NULL,40000,4,NULL,NULL,NULL);
INSERT INTO "accounts"(_rowid_,"id","name","uuid","account_kind","key_source","hd_seed_fingerprint","hd_account_index","ufvk","uivk","orchard_ivk_item_cache","sapling_ivk_item_cache","p2pkh_ivk_item_cache","p2sh_ivk_item_cache","birthday_height","birthday_sapling_tree_size","birthday_orchard_tree_size","recover_until_height","has_spend_key","zcashd_legacy_address_index") VALUES(1,1,'',X'cb8fe40969bd4362af62126f1f94e835',0,NULL,X'21ed3d7882c7e37fe012b54a6408048048cb09782d4b2938617da793ccd27815',0,'uviewregtest1td4fxalun47yu3erk09atltkwh84wcxzz067cyual0wrs4vskmwym6fshe0v0l2juv4wuc9uxv4kjyhrshfszzexstaxt58965k8zrru6738vds2skke86wfx5m28sz79cxuxlm3tmn7l35t9d2ckr2wxh6z842d09d72cqqc4hkjvth7tx9njslgsjdn9uxrcdkc3wlkp83ljfn264q9la72tzf3rmqma0n7pqy754g4ank5f6dhx89nhhmz5z30emt246l5kuagm5fxsq6mzu8v4uey2wf85n0lxjd4qk8angn3e47dekxpz0fs3495uwmj6mqc28c2ftcyatr3flqay5m0pdrlk3n35jzsa27fn8g2ujuwxgwlzjmzu5fx4gpthhjeweclygmvuvd4rpx0ezzfp2upuu054w26pyyjra9ruql00cmgsndlmzxpm0fdypszupc32qgemav29wax0esy5thphwr5svt4m8szkemqu4cs2wn','uivkregtest1g8vyauus6gea54gdywmfuct2620pjwkykm0cy650k2y4gfpudtprmun3kqf0c02xhwgsgvaxwt6shpzyrcdju2nlzqp3ayj8tkdycd6epr4ddjdq9x2zph7kk99fa2f3rux44rnsw9uyh9cnf6rl9szay5xr7w4xxn5rmvreeaulypl42rrampr0r27u3wy0r0kygkn3a99ths0eq2satptys9galj9qkhhqg69f04g8g4cw7grhzt5whnle49gsn62p9udwgtkxqwy3ncztuf5lg934hcu54vlw600e4ku2af0mcv6e2pqwkjtflslzl7789s6t02fmvfaztnsgd4le7dmy44',X'a65c993d502a8d40a868545fa50f8a15ed9316ead827d4bc0039243e4635a58fd28b948e1dec6a83de99fa4ded1814db8642c280cd298fc1bb58848e8fcc291f',X'89852137158a60cc4ea81569760651f2523af019de4b006a63582716bf85aa03518c66298d16cff9e358c19cd692168773e07bfa33ad48aa87a1d4fdd8f19d03',X'dccac779331f02571dcd5a81f032147c3c2b08b405bfcd4591fbe44e5776f14302387da354548547d23f3dc1e9bb364c90bc26176a15fe974f3bee1e9f6ca94a28',NULL,39999,0,0,NULL,1,-1);
INSERT INTO "tpir_meta"(_rowid_,"id","applied_mode","policy_generation","min_reader_version") VALUES(0,0,0,0,1);
INSERT INTO "tpir_output_origins"(_rowid_,"output_id","origin") VALUES(1,1,1);
INSERT INTO "ironwood_enhance_routing"(_rowid_,"transaction_id","route","history_expiry_height","has_transparent_outputs") VALUES(1,1,1,NULL,NULL);
INSERT INTO "ironwood_spend_journal"(_rowid_,"block_height","tx_index","txid") VALUES(1,39999,1,X'0909090909090909090909090909090909090909090909090909090909090909');
INSERT INTO "ironwood_spend_journal_nullifiers"(_rowid_,"block_height","tx_index","action_index","nf") VALUES(1,39999,1,0,X'0000000000000000000000000000000000000000000000000000000000000000');
INSERT INTO "ironwood_journal_coverage"(_rowid_,"account_id","start_height","end_height") VALUES(1,1,39999,40001);
INSERT INTO "ext_viewing_version"(_rowid_,"id","version") VALUES(1,1,2);
INSERT INTO "ext_viewing_accounts"(_rowid_,"account_uuid","metadata") VALUES(1,X'cb8fe40969bd4362af62126f1f94e835','{"birthday":{"firstScanHeight":39999,"genesis":"0303030303030303030303030303030303030303030303030303030303030303","parameters":"7b22656e636f64696e67223a2272656774657374222c224f76657277696e746572223a31302c225361706c696e67223a32302c22426c6f73736f6d223a33302c224865617274776f6f64223a34302c2243616e6f7079223a35302c224e7535223a36302c224e7536223a37302c224e75365f31223a38302c224e75365f32223a39302c224e75365f33223a3130307d","priorTreeState":"0a077265677465737410beb8021a403037303730373037303730373037303730373037303730373037303730373037303730373037303730373037303730373037303730373037303730373037303720012a0630303030303032063030303030303a06303030303030","source":"checkpoint"},"enabledPools":["transparent","sapling","ironwood"],"name":null}');
INSERT INTO "ext_viewing_addresses"(_rowid_,"account_uuid","address","diversifier") VALUES(1,X'cb8fe40969bd4362af62126f1f94e835','tmGf9zpCKEuyJqLcxX1kt4GdS4d5fMoLkyj','2');
INSERT INTO "ext_wallet_revision"(_rowid_,"id","epoch","sequence") VALUES(1,1,X'9e06cf7ded84cddc08a2f8113ad3cd76',13);
INSERT INTO "ext_wallet_creation_snapshot"(_rowid_,"id","height","hash","tree") VALUES(1,1,40000,X'0808080808080808080808080808080808080808080808080808080808080808',NULL);
INSERT INTO "ext_wallet_proposals"(_rowid_,"sequence","operation","account","plan","policy","revision") VALUES(1,1,X'c117e4c31165aa69ca741ac7389c4d28f3426fa1059071947f1ba3184e6edb33',X'cb8fe40969bd4362af62126f1f94e835',X'0801100318c1b80222a1020ad6017a636173683a3f616464726573733d746d4766397a70434b4575794a714c637858316b7434476453346435664d6f4c6b796a26616d6f756e743d302e3030303126616464726573732e313d7572656774657374316a337330383035323435743336616c6c776e776d767a6532346a667163613066723476736771616e373473396d356e3667386a713970373939737838306c3834726a6434676b3733707079373374756a3678356337776774306d6a32366c32367463346e6867376426616d6f756e742e313d302e30303031266d656d6f2e313d39671202100112040801100218bfb802222a0a280a200909090909090909090909090909090909090909090909090909090909090909100220d086032a0c0a0508987510021098751a002a0408011001308680808008','{"changePool":"sapling","confirmations":{"allowZeroConfirmationShielding":false,"trusted":1,"untrusted":1},"expiry":{"blocks":40,"kind":"offset"},"feeRule":"zip317-standard","lockExpiryBlocks":20,"spendPools":["sapling"],"transparent":"disallow"}','9e06cf7ded84cddc08a2f8113ad3cd76:6');
INSERT INTO "ext_wallet_proposal_intents"(_rowid_,"key","intent","operation") VALUES(1,'ddd90e959c04668631acf76c7c34197de7f92edff3699fbec08fc025defed3d4','c83405504d94dd7cb67b280faad561b8abb2152e9a2f15b1fa7bc514d6a93f6c',X'c117e4c31165aa69ca741ac7389c4d28f3426fa1059071947f1ba3184e6edb33');
INSERT INTO "ext_wallet_pczt"(_rowid_,"operation","artifact","bytes") VALUES(1,X'c117e4c31165aa69ca741ac7389c4d28f3426fa1059071947f1ba3184e6edb33','178aade49e612a990b93521c4d986d13eae861cc2657fc556b711b9f3eee8b9b',X'50435a54020000000698ed92c40ddbac94bd030100e9b802010001227a636173685f636c69656e745f6261636b656e643a70726f706f73616c5f696e666f13cb8fe40969bd4362af62126f1f94e835c1b802010001904e1976a9144c2e2bf28069045a8eb627c839ff2306b73bba3088ac00000123746d4766397a70434b4575794a714c637858316b7434476453346435664d6f4c6b796a01207a636173685f636c69656e745f6261636b656e643a6f75747075745f696e666f0100010178d88a2d28e419bed54b0c0f01146f0390cd4d67069a462363c73addda3df0b9600a564e581e06ee484baa4ebdd2c921d9f47d0b308704a3711e0cb100090fdbb771333432e1ab571fb1ed171e13f2bba70822ce72c7043a850ce40cfcaa735c0000019160a7b439d2ac37cae964c1cec647730fe8e304f723f8a78e43307fd4847b4019f6d3b06287f3b27c893901d08603017b198a3b7628213b7257d7f5f18daf5d3ec67a06c4d8616389583d7778e8020700011eafe7cb66f540a3dbaab4d616257974e3b37b8bd1ba7b5d5c373c8b09d183010001000100000000000000000000000000000000000000000000000000000000000000817de36ab2d57feb077634bca77819c8e0bd298c04f6fed0e6a83cc1356ca155ffe9fc03f18b176c998806439ff0bb8ad193afdb27b2ccbc88856916dd804e34d8283386ef2ef07ebdbb4383c12a739a953a4d6e0d6fb1139a4036d693bfbb6ce110de65c907b9dea4ae0bd83a4b0a51bea175646a64c12b4c9f931b2cb31b49912d82b2c2bca231f71efcf61737fbf0a08befa0416215aeef53e8bb6d23390a8ac9cf9c391e3fd42891d27238a81a8a5c1d3a72b1bcbea8cf44a58ce7389613d6c639ac24b46bd19341c91b13fdcab31581ddaf7f1411336a271f3d0aa528137b99abdc3730991cc9274727d7d82d28cb794edbc7034b4f0053ff7c4b68044443ff5457f13b926b61df552d4e402ee6dc1463f99a535f9a713439264d5b616bba49b659fbd0b7334211ea6a9d9df185c757e70aa81da562fb912b84f49bce724777c8776a3b1e69b73a62fa701fa4f7a6282d9aee2c7a6b82e7937d7081c23cec677114c27206f5debc1c1ed66f95e2b1885da5b7be3d736b1de985794730481b77dac4d24fb7258c3c528704c59430b630718bec486421837021cf75dab651bd74b25aacb92378a871bf27d225cfc26baca344a1ea35fdd94510f3d157082cd6acdedf95f608e09fa53fb43dcd0990475726c5131210c9e5caeab97f0e642f1ea6675f9551eeb9dfaaa9247bc9858270d3d3a4c5afa7177a984d5ed1be24516edb16d01907b759977d7650dad7e3ec049af1a3d875380b697c862c9ec5d51ccd1c8dbf6e3acc7a80439bc4962cf25b9dce7c896f3a5bd70803fc5a0e33cf006aca8448d8263e547d5ff2950e2ed3839e998d31cbc6ac9fd57bc6002b1592168d5fa43e5a10d11605ac7430ba1f5d81fb1b68d29a640405767749e84152767308eeab0c13abd6069e6310197bf80f9c1ea6de78fd19cbae24d4a520e6cf30230769557bc682b1bf308646fd0b22e648e8b9e98f57e29f5af40f6edb833e2c494c6937d78f42685f84b43ad3b7b00f81285662f85c6a68ef11d62ad1a3ee0850fee0e52802cb0c46b1eb4d376c62697f4759f6c8917fa352571202fd778fd71216d6252968971a83da8521d65382e61f0176646d771c91528e3276ee45383e4ad2e1642c9a462229289e5b0e3b7f9008e0301cbb93385ee0e21da2545073cb58a5122c08ff9c161d9ca6fc462073396c7d7d38e8ee48cdb3bea7e2230134ed6a28e7b841dcbc47cceb69d7cb8d94245fb7cb2ba3a7a6bc18f13f945f7dbd6e2ae1f34b034d4a3cd28557e2907ebf990c918f64ecb50a94f01d6fda5ca5c7ef7212935f14b676509b81eb49ef25f39269ed72309238b4c145803544b646dca62db2eed031d4d6a4f02a097f80b54cc1541d4163c6b6f5971f88b6e41d35c5381401b24c174aa22455e0d24e8e0e2d18b4144aaeda7b1e897d01482c7fd1e26edc0c0121ed3d7882c7e37fe012b54a6408048048cb09782d4b2938617da793ccd2781503a080808008818080800880808080080000021502f5fafecf6efc500c5a283782369cf943450f7c7b592abbb85c430bb11726a047a006600f8da40dd210ff1e909686e956fc42c6c7e2a28359d66435f1740a3b2fe0ac5bca31db0ffb99ac5a6e1d587e3dd2f75561d50d1fa5bf75930defbac404dc01ef4abb92ae07ec1c327d7cad36bd66ba7be9655460dbb22ef6db6483fbf8c8b90cffb88dc7f6095294d67cf2e4ac05cf6d03478f8ba847e9a06d4054954b8164a1b00589b1a6c6b75a6128fd575de8e28cb171ac7af7d4d5c9e6386be341c91a396f7a7c5ae571536692f866651163c6a6f0fc3e3bfc09dc5dd0b2044c43a8112f5ec553071a438c37cb8da805454ad74e48b3bc08c01bd9ea9cb8aeb277daf4846b4f1f405e4707bb4ebfc1e19d8d039226b78fe206a152d81cb625226aef89d813590b27121fde36efee92ff38d0a5b67319b700073130c9bb2bf04799e0ab6e09149912941c04074d73dd28e150ae0ab6cd0db2200cd61994629841159f9c445a0868478b14f542cbe3a1cfb78ad8c7260d634cf32c578295737bd239a4a2ae761ffac1cf61cb50897b22cb4ea4a949341e8781d91fcf52e20335b8686c85deac86b1126970903e1702b4ae677ed1466916618b01d803359e0b8ab0f0a83bf9df68d13860c383004dc88ecf56cf1ff095435071eef8cf549cae3112708fb6dc0f877a7f2561b76a414d52e6bc76e73495d6754d71dc0a82ce1bb032a994b407a856af5fdb92d656672e4f688a30bad2e362b4f31ea1b4c994f5bf2d3898bf81c34bd0826313c71d8113ac88ce067648278086ff7a096d3bc72ab7a37cff0a9d6e7e60c16d69d37edbe42f6559e63a657967192172af931c420ae1f35a73ed3f46792a445e780f0f21c9ed0f80dabbf722a0bf0a8f83d7eca336652030a80d30c37f5acbc91e1cff43a6452625abf4a8cb89c44b816cea84d5772975254e9ec140501209fe7fcccda8b408767f0c0fb6b7c6674f9fbd4ea0ca658eb931cbbab8956d5c0d1d75bdd181f2f546ea14108d7ed9d1050719bbd713eea48232dbc15f08df9fce1422fe7411386e6ed2cef42359540001a40c4582f5ead52b09b89ee5d7230cec43f775cf879ec9e8cd5083ec2eaa7c735e1c6489e247ee12266b4501904e0130a799305abee339c03797a9e85c07d4141c8bea63914be70d9f11b72ca17b97016ac776fcaacf1bb2f62f39199a3f151f62dbd1e0b0ff3cee3b5c106232509f05000001717572656774657374316a337330383035323435743336616c6c776e776d767a6532346a667163613066723476736771616e373473396d356e3667386a713970373939737838306c3834726a6434676b3733707079373374756a3678356337776774306d6a32366c32367463346e6867376401207a636173685f636c69656e745f6261636b656e643a6f75747075745f696e666f01006a2fd04085abe5770e8a05808cdeaa34fbf31b72d5924895e98852a58079efd7d18bc4110f2d9c306eb62da92ff6a1a2fb7a6d8450e255d6de445095b5c3735b91239cf9b46f6f5c3817ca1582d023a5d8d56488a03a399f892f773d7903c098c40413f59bdeeb550c04cb63ccbc24ce1802b21b5bd45bd598cd7ea88022af9bebd5dd79a02746cd15ced9a2c3ab8202ba5a556950df3c989cd8cd08e8ef6af5af1e23c5662a656ba687626c6f85d5686a6a13bf44e9e15f58fd4fa0d777adaa83fd8f996caa84f7ee2ed7227d524e9999bb9b66ef548e4ad70461fe91ddc1ec8ca85c905ade2ba5ed52f4b0712fbcd7081deeddf8f5cbac0d246af48d8a9a42b18dbb8dffd1343b994596aef39ba416bd26ab2d1fa31a087f877cdb69898bdf1a2f2889b123aa2b7cfe41d522ae8476a7784b3af1fa7b641abcba5eebf3a4614970d2ccfcd7ca89345b682e5e18a4d11b3dd0a1ab6473a4c257a5f90b628082743759e916358635bbd5861fb48442ba11e4121a18059f42c0e5343a5a96ad176ae757d80ceeb1c46e3ec4090b3aab3faf125d7b9d4d4b9ae155c25c4ba0f329cd684f2981d72afdaa578e9589cf68de1b67ed6c13407456472dc5f06a1ffc48ed0d705acea0bbec76e14a139a82d069dc786758a40c683a5a1cd56f53c3a55f4e496c06412b0725581df16d61a4932335aad6a6c476e2f49ba74209d08c66b5f2a82c5812c11906561dc3d0593db85df74f66532b776bb2598a329a7cd8d4ec5ceca254bad23a414313f88d8b9f820d3e067955e2f1fb892f3e3195139c70b352310725a0d42621d217c1f85a285c03f5d3eb0e21e737dee04d9e6bfb7c2c49b97a08b6dc596cbbf2c6a8ca20674dc8df24fabd77efeec9714028df7cdba57ffd0233dde072ef1caee68d0992c2ffc9d2c274c9947c1106e2afd4422c79fd3595986e0dbebf5049addc7044c3e19f1477e32c5c1d809df013734f67b4268b8d4dd60f82a991bc670d458ed8a15ea17e725cbe49456d7a9d7042b56f108e1d01bda64ee324658e86966a9c0ee69f80d9eafd05ad8a3c73000196ede6e4856c3ce9861555dc4fb24d7255fbcdbb753571b185a4fa98d4158f90030cef98fe33e19f38db5b01987501b2ebe623477cfd75a37f753c508dc4591e9935d69927dfef8292384fa43b069d016bcaa9180d7ace0cf1a250b3ad118c262be0fe8596de6c545417d15a9b81b10400000001207a636173685f636c69656e745f6261636b656e643a6f75747075745f696e666f1102cb8fe40969bd4362af62126f1f94e835d086030133e4557819b67a889571641d3171f02ae744fb3cdaaa3bb6851478bc33b90d6d01004abe8d0dbaedb476e8f2d662f43fd55633df258b17392175738e3326b4b0050000');
INSERT INTO "ext_wallet_pczt_artifacts"(_rowid_,"sequence","operation","artifact","bytes") VALUES(1,1,X'c117e4c31165aa69ca741ac7389c4d28f3426fa1059071947f1ba3184e6edb33','3da65926bd16148c39d52ea096634eb675f3c04db2580affedb85539f1bb3b6f',X'50435a54020000000698ed92c40ddbac94bd030100e9b802010001227a636173685f636c69656e745f6261636b656e643a70726f706f73616c5f696e666f13cb8fe40969bd4362af62126f1f94e835c1b802010001904e1976a9144c2e2bf28069045a8eb627c839ff2306b73bba3088ac00000123746d4766397a70434b4575794a714c637858316b7434476453346435664d6f4c6b796a01207a636173685f636c69656e745f6261636b656e643a6f75747075745f696e666f0100010178d88a2d28e419bed54b0c0f01146f0390cd4d67069a462363c73addda3df0b9600a564e581e06ee484baa4ebdd2c921d9f47d0b308704a3711e0cb100090fdbb771333432e1ab571fb1ed171e13f2bba70822ce72c7043a850ce40cfcaa735c0001eebebe22cb4a4fc21807a5c4a7abe412d0038c23bdfeef922b2bc26b7f9f6f27164b098ea06df7c60e28cd18346b4fb66ca9e23c6118b3258975c9e1a1f67c07019160a7b439d2ac37cae964c1cec647730fe8e304f723f8a78e43307fd4847b4019f6d3b06287f3b27c893901d08603017b198a3b7628213b7257d7f5f18daf5d3ec67a06c4d8616389583d7778e8020700011eafe7cb66f540a3dbaab4d616257974e3b37b8bd1ba7b5d5c373c8b09d18301019f2a5482b353b4a3b7f6b52ec7dc81cc45093ad3c81588a01842fe3bf676f5a13155d6c83786985afd31a5e2c3c5f0d034b9c2ccf6c14b93054ac9ee2cedc90701000100000000000000000000000000000000000000000000000000000000000000817de36ab2d57feb077634bca77819c8e0bd298c04f6fed0e6a83cc1356ca155ffe9fc03f18b176c998806439ff0bb8ad193afdb27b2ccbc88856916dd804e34d8283386ef2ef07ebdbb4383c12a739a953a4d6e0d6fb1139a4036d693bfbb6ce110de65c907b9dea4ae0bd83a4b0a51bea175646a64c12b4c9f931b2cb31b49912d82b2c2bca231f71efcf61737fbf0a08befa0416215aeef53e8bb6d23390a8ac9cf9c391e3fd42891d27238a81a8a5c1d3a72b1bcbea8cf44a58ce7389613d6c639ac24b46bd19341c91b13fdcab31581ddaf7f1411336a271f3d0aa528137b99abdc3730991cc9274727d7d82d28cb794edbc7034b4f0053ff7c4b68044443ff5457f13b926b61df552d4e402ee6dc1463f99a535f9a713439264d5b616bba49b659fbd0b7334211ea6a9d9df185c757e70aa81da562fb912b84f49bce724777c8776a3b1e69b73a62fa701fa4f7a6282d9aee2c7a6b82e7937d7081c23cec677114c27206f5debc1c1ed66f95e2b1885da5b7be3d736b1de985794730481b77dac4d24fb7258c3c528704c59430b630718bec486421837021cf75dab651bd74b25aacb92378a871bf27d225cfc26baca344a1ea35fdd94510f3d157082cd6acdedf95f608e09fa53fb43dcd0990475726c5131210c9e5caeab97f0e642f1ea6675f9551eeb9dfaaa9247bc9858270d3d3a4c5afa7177a984d5ed1be24516edb16d01907b759977d7650dad7e3ec049af1a3d875380b697c862c9ec5d51ccd1c8dbf6e3acc7a80439bc4962cf25b9dce7c896f3a5bd70803fc5a0e33cf006aca8448d8263e547d5ff2950e2ed3839e998d31cbc6ac9fd57bc6002b1592168d5fa43e5a10d11605ac7430ba1f5d81fb1b68d29a640405767749e84152767308eeab0c13abd6069e6310197bf80f9c1ea6de78fd19cbae24d4a520e6cf30230769557bc682b1bf308646fd0b22e648e8b9e98f57e29f5af40f6edb833e2c494c6937d78f42685f84b43ad3b7b00f81285662f85c6a68ef11d62ad1a3ee0850fee0e52802cb0c46b1eb4d376c62697f4759f6c8917fa352571202fd778fd71216d6252968971a83da8521d65382e61f0176646d771c91528e3276ee45383e4ad2e1642c9a462229289e5b0e3b7f9008e0301cbb93385ee0e21da2545073cb58a5122c08ff9c161d9ca6fc462073396c7d7d38e8ee48cdb3bea7e2230134ed6a28e7b841dcbc47cceb69d7cb8d94245fb7cb2ba3a7a6bc18f13f945f7dbd6e2ae1f34b034d4a3cd28557e2907ebf990c918f64ecb50a94f01d6fda5ca5c7ef7212935f14b676509b81eb49ef25f39269ed72309238b4c145803544b646dca62db2eed031d4d6a4f02a097f80b54cc1541d4163c6b6f5971f88b6e41d35c5381401b24c174aa22455e0d24e8e0e2d18b4144aaeda7b1e897d01482c7fd1e26edc0c0121ed3d7882c7e37fe012b54a6408048048cb09782d4b2938617da793ccd2781503a080808008818080800880808080080000021502f5fafecf6efc500c5a283782369cf943450f7c7b592abbb85c430bb11726a047a006600f8da40dd210ff1e909686e956fc42c6c7e2a28359d66435f1740a3b2fe0ac5bca31db0ffb99ac5a6e1d587e3dd2f75561d50d1fa5bf75930defbac404dc01ef4abb92ae07ec1c327d7cad36bd66ba7be9655460dbb22ef6db6483fbf8c8b90cffb88dc7f6095294d67cf2e4ac05cf6d03478f8ba847e9a06d4054954b8164a1b00589b1a6c6b75a6128fd575de8e28cb171ac7af7d4d5c9e6386be341c91a396f7a7c5ae571536692f866651163c6a6f0fc3e3bfc09dc5dd0b2044c43a8112f5ec553071a438c37cb8da805454ad74e48b3bc08c01bd9ea9cb8aeb277daf4846b4f1f405e4707bb4ebfc1e19d8d039226b78fe206a152d81cb625226aef89d813590b27121fde36efee92ff38d0a5b67319b700073130c9bb2bf04799e0ab6e09149912941c04074d73dd28e150ae0ab6cd0db2200cd61994629841159f9c445a0868478b14f542cbe3a1cfb78ad8c7260d634cf32c578295737bd239a4a2ae761ffac1cf61cb50897b22cb4ea4a949341e8781d91fcf52e20335b8686c85deac86b1126970903e1702b4ae677ed1466916618b01d803359e0b8ab0f0a83bf9df68d13860c383004dc88ecf56cf1ff095435071eef8cf549cae3112708fb6dc0f877a7f2561b76a414d52e6bc76e73495d6754d71dc0a82ce1bb032a994b407a856af5fdb92d656672e4f688a30bad2e362b4f31ea1b4c994f5bf2d3898bf81c34bd0826313c71d8113ac88ce067648278086ff7a096d3bc72ab7a37cff0a9d6e7e60c16d69d37edbe42f6559e63a657967192172af931c420ae1f35a73ed3f46792a445e780f0f21c9ed0f80dabbf722a0bf0a8f83d7eca336652030a80d30c37f5acbc91e1cff43a6452625abf4a8cb89c44b816cea84d5772975254e9ec140501209fe7fcccda8b408767f0c0fb6b7c6674f9fbd4ea0ca658eb931cbbab8956d5c0d1d75bdd181f2f546ea14108d7ed9d1050719bbd713eea48232dbc15f08df9fce1422fe7411386e6ed2cef42359540001a40c4582f5ead52b09b89ee5d7230cec43f775cf879ec9e8cd5083ec2eaa7c735e1c6489e247ee12266b4501904e0130a799305abee339c03797a9e85c07d4141c8bea63914be70d9f11b72ca17b97016ac776fcaacf1bb2f62f39199a3f151f62dbd1e0b0ff3cee3b5c106232509f05000001717572656774657374316a337330383035323435743336616c6c776e776d767a6532346a667163613066723476736771616e373473396d356e3667386a713970373939737838306c3834726a6434676b3733707079373374756a3678356337776774306d6a32366c32367463346e6867376401207a636173685f636c69656e745f6261636b656e643a6f75747075745f696e666f01006a2fd04085abe5770e8a05808cdeaa34fbf31b72d5924895e98852a58079efd7d18bc4110f2d9c306eb62da92ff6a1a2fb7a6d8450e255d6de445095b5c3735b91239cf9b46f6f5c3817ca1582d023a5d8d56488a03a399f892f773d7903c098c40413f59bdeeb550c04cb63ccbc24ce1802b21b5bd45bd598cd7ea88022af9bebd5dd79a02746cd15ced9a2c3ab8202ba5a556950df3c989cd8cd08e8ef6af5af1e23c5662a656ba687626c6f85d5686a6a13bf44e9e15f58fd4fa0d777adaa83fd8f996caa84f7ee2ed7227d524e9999bb9b66ef548e4ad70461fe91ddc1ec8ca85c905ade2ba5ed52f4b0712fbcd7081deeddf8f5cbac0d246af48d8a9a42b18dbb8dffd1343b994596aef39ba416bd26ab2d1fa31a087f877cdb69898bdf1a2f2889b123aa2b7cfe41d522ae8476a7784b3af1fa7b641abcba5eebf3a4614970d2ccfcd7ca89345b682e5e18a4d11b3dd0a1ab6473a4c257a5f90b628082743759e916358635bbd5861fb48442ba11e4121a18059f42c0e5343a5a96ad176ae757d80ceeb1c46e3ec4090b3aab3faf125d7b9d4d4b9ae155c25c4ba0f329cd684f2981d72afdaa578e9589cf68de1b67ed6c13407456472dc5f06a1ffc48ed0d705acea0bbec76e14a139a82d069dc786758a40c683a5a1cd56f53c3a55f4e496c06412b0725581df16d61a4932335aad6a6c476e2f49ba74209d08c66b5f2a82c5812c11906561dc3d0593db85df74f66532b776bb2598a329a7cd8d4ec5ceca254bad23a414313f88d8b9f820d3e067955e2f1fb892f3e3195139c70b352310725a0d42621d217c1f85a285c03f5d3eb0e21e737dee04d9e6bfb7c2c49b97a08b6dc596cbbf2c6a8ca20674dc8df24fabd77efeec9714028df7cdba57ffd0233dde072ef1caee68d0992c2ffc9d2c274c9947c1106e2afd4422c79fd3595986e0dbebf5049addc7044c3e19f1477e32c5c1d809df013734f67b4268b8d4dd60f82a991bc670d458ed8a15ea17e725cbe49456d7a9d7042b56f108e1d01bda64ee324658e86966a9c0ee69f80d9eafd05ad8a3c73000196ede6e4856c3ce9861555dc4fb24d7255fbcdbb753571b185a4fa98d4158f90030cef98fe33e19f38db5b01987501b2ebe623477cfd75a37f753c508dc4591e9935d69927dfef8292384fa43b069d016bcaa9180d7ace0cf1a250b3ad118c262be0fe8596de6c545417d15a9b81b10400000001207a636173685f636c69656e745f6261636b656e643a6f75747075745f696e666f1102cb8fe40969bd4362af62126f1f94e835d086030133e4557819b67a889571641d3171f02ae744fb3cdaaa3bb6851478bc33b90d6d01004abe8d0dbaedb476e8f2d662f43fd55633df258b17392175738e3326b4b0050000');
INSERT INTO "ext_wallet_pczt_artifacts"(_rowid_,"sequence","operation","artifact","bytes") VALUES(2,2,X'c117e4c31165aa69ca741ac7389c4d28f3426fa1059071947f1ba3184e6edb33','05d149a8193308c79dc8327915d4c124b6830805d9a9020deaf9174bfe37e7d8',X'50435a54020000000698ed92c40ddbac94bd030100e9b802010001227a636173685f636c69656e745f6261636b656e643a70726f706f73616c5f696e666f13cb8fe40969bd4362af62126f1f94e835c1b802010001904e1976a9144c2e2bf28069045a8eb627c839ff2306b73bba3088ac00000123746d4766397a70434b4575794a714c637858316b7434476453346435664d6f4c6b796a01207a636173685f636c69656e745f6261636b656e643a6f75747075745f696e666f0100010178d88a2d28e419bed54b0c0f01146f0390cd4d67069a462363c73addda3df0b9600a564e581e06ee484baa4ebdd2c921d9f47d0b308704a3711e0cb100090fdbb771333432e1ab571fb1ed171e13f2bba70822ce72c7043a850ce40cfcaa735c01a20baf55606e1d499abf6aa00aac2c494e5fdc407b72833333e9cc8a7f2e65a0de5cd053f95f351a6e54adc9488c4305a87e7761fde631b4c43e7842de5c352abfce177665c79fdcdfc0a9938523682fff7b07492f4e4f16a58c831d29d2c03709aff52f8622ddbc6005253a20d8295e9f8d66ac3d20f247a6a0999417376cc1f737e3e75326f53878ce91992ffcfb1c81fd1a006dfa797edf9b6d350d33a45e18ad3d89d27b3ffdbce68cf69e1997aee598c06922d2a26858db821eae4e057f01eebebe22cb4a4fc21807a5c4a7abe412d0038c23bdfeef922b2bc26b7f9f6f27164b098ea06df7c60e28cd18346b4fb66ca9e23c6118b3258975c9e1a1f67c07019160a7b439d2ac37cae964c1cec647730fe8e304f723f8a78e43307fd4847b4019f6d3b06287f3b27c893901d08603017b198a3b7628213b7257d7f5f18daf5d3ec67a06c4d8616389583d7778e8020700011eafe7cb66f540a3dbaab4d616257974e3b37b8bd1ba7b5d5c373c8b09d18301019f2a5482b353b4a3b7f6b52ec7dc81cc45093ad3c81588a01842fe3bf676f5a13155d6c83786985afd31a5e2c3c5f0d034b9c2ccf6c14b93054ac9ee2cedc90701000100000000000000000000000000000000000000000000000000000000000000817de36ab2d57feb077634bca77819c8e0bd298c04f6fed0e6a83cc1356ca155ffe9fc03f18b176c998806439ff0bb8ad193afdb27b2ccbc88856916dd804e34d8283386ef2ef07ebdbb4383c12a739a953a4d6e0d6fb1139a4036d693bfbb6ce110de65c907b9dea4ae0bd83a4b0a51bea175646a64c12b4c9f931b2cb31b49912d82b2c2bca231f71efcf61737fbf0a08befa0416215aeef53e8bb6d23390a8ac9cf9c391e3fd42891d27238a81a8a5c1d3a72b1bcbea8cf44a58ce7389613d6c639ac24b46bd19341c91b13fdcab31581ddaf7f1411336a271f3d0aa528137b99abdc3730991cc9274727d7d82d28cb794edbc7034b4f0053ff7c4b68044443ff5457f13b926b61df552d4e402ee6dc1463f99a535f9a713439264d5b616bba49b659fbd0b7334211ea6a9d9df185c757e70aa81da562fb912b84f49bce724777c8776a3b1e69b73a62fa701fa4f7a6282d9aee2c7a6b82e7937d7081c23cec677114c27206f5debc1c1ed66f95e2b1885da5b7be3d736b1de985794730481b77dac4d24fb7258c3c528704c59430b630718bec486421837021cf75dab651bd74b25aacb92378a871bf27d225cfc26baca344a1ea35fdd94510f3d157082cd6acdedf95f608e09fa53fb43dcd0990475726c5131210c9e5caeab97f0e642f1ea6675f9551eeb9dfaaa9247bc9858270d3d3a4c5afa7177a984d5ed1be24516edb16d01907b759977d7650dad7e3ec049af1a3d875380b697c862c9ec5d51ccd1c8dbf6e3acc7a80439bc4962cf25b9dce7c896f3a5bd70803fc5a0e33cf006aca8448d8263e547d5ff2950e2ed3839e998d31cbc6ac9fd57bc6002b1592168d5fa43e5a10d11605ac7430ba1f5d81fb1b68d29a640405767749e84152767308eeab0c13abd6069e6310197bf80f9c1ea6de78fd19cbae24d4a520e6cf30230769557bc682b1bf308646fd0b22e648e8b9e98f57e29f5af40f6edb833e2c494c6937d78f42685f84b43ad3b7b00f81285662f85c6a68ef11d62ad1a3ee0850fee0e52802cb0c46b1eb4d376c62697f4759f6c8917fa352571202fd778fd71216d6252968971a83da8521d65382e61f0176646d771c91528e3276ee45383e4ad2e1642c9a462229289e5b0e3b7f9008e0301cbb93385ee0e21da2545073cb58a5122c08ff9c161d9ca6fc462073396c7d7d38e8ee48cdb3bea7e2230134ed6a28e7b841dcbc47cceb69d7cb8d94245fb7cb2ba3a7a6bc18f13f945f7dbd6e2ae1f34b034d4a3cd28557e2907ebf990c918f64ecb50a94f01d6fda5ca5c7ef7212935f14b676509b81eb49ef25f39269ed72309238b4c145803544b646dca62db2eed031d4d6a4f02a097f80b54cc1541d4163c6b6f5971f88b6e41d35c5381401b24c174aa22455e0d24e8e0e2d18b4144aaeda7b1e897d01482c7fd1e26edc0c0121ed3d7882c7e37fe012b54a6408048048cb09782d4b2938617da793ccd2781503a080808008818080800880808080080000021502f5fafecf6efc500c5a283782369cf943450f7c7b592abbb85c430bb11726a047a006600f8da40dd210ff1e909686e956fc42c6c7e2a28359d66435f1740a3b2fe0ac5bca31db0ffb99ac5a6e1d587e3dd2f75561d50d1fa5bf75930defbac404dc01ef4abb92ae07ec1c327d7cad36bd66ba7be9655460dbb22ef6db6483fbf8c8b90cffb88dc7f6095294d67cf2e4ac05cf6d03478f8ba847e9a06d4054954b8164a1b00589b1a6c6b75a6128fd575de8e28cb171ac7af7d4d5c9e6386be341c91a396f7a7c5ae571536692f866651163c6a6f0fc3e3bfc09dc5dd0b2044c43a8112f5ec553071a438c37cb8da805454ad74e48b3bc08c01bd9ea9cb8aeb277daf4846b4f1f405e4707bb4ebfc1e19d8d039226b78fe206a152d81cb625226aef89d813590b27121fde36efee92ff38d0a5b67319b700073130c9bb2bf04799e0ab6e09149912941c04074d73dd28e150ae0ab6cd0db2200cd61994629841159f9c445a0868478b14f542cbe3a1cfb78ad8c7260d634cf32c578295737bd239a4a2ae761ffac1cf61cb50897b22cb4ea4a949341e8781d91fcf52e20335b8686c85deac86b1126970903e1702b4ae677ed1466916618b01d803359e0b8ab0f0a83bf9df68d13860c383004dc88ecf56cf1ff095435071eef8cf549cae3112708fb6dc0f877a7f2561b76a414d52e6bc76e73495d6754d71dc0a82ce1bb032a994b407a856af5fdb92d656672e4f688a30bad2e362b4f31ea1b4c994f5bf2d3898bf81c34bd0826313c71d8113ac88ce067648278086ff7a096d3bc72ab7a37cff0a9d6e7e60c16d69d37edbe42f6559e63a657967192172af931c420ae1f35a73ed3f46792a445e780f0f21c9ed0f80dabbf722a0bf0a8f83d7eca336652030a80d30c37f5acbc91e1cff43a6452625abf4a8cb89c44b816cea84d5772975254e9ec140501209fe7fcccda8b408767f0c0fb6b7c6674f9fbd4ea0ca658eb931cbbab8956d5c0d1d75bdd181f2f546ea14108d7ed9d1050719bbd713eea48232dbc15f08df9fce1422fe7411386e6ed2cef4235954019756555d15c6e016e104b9fe8ad0d41f06db6b3ce27e048cba94c09a4522b53323e657f6be69bebf70b27b8ae0b03e9c8de1d2ca97d2c9e0de80989a7e5a6f4c62f26966a3d3108304ddee2b33de9ee5c0f2ab17583ec66a6836745c2016832c0a615735e4029a951399d3e13e8c2d74981d2a31767f6fa77ff4740979431615507e08f4f4cddba35ef643e10801257bab96be53ba755804dd4bb49621e1689afc02d7997ef52ae85dd22d7d74149e03c29690424daeba81a807d39563e27d5f01a40c4582f5ead52b09b89ee5d7230cec43f775cf879ec9e8cd5083ec2eaa7c735e1c6489e247ee12266b4501904e0130a799305abee339c03797a9e85c07d4141c8bea63914be70d9f11b72ca17b97016ac776fcaacf1bb2f62f39199a3f151f62dbd1e0b0ff3cee3b5c106232509f05000001717572656774657374316a337330383035323435743336616c6c776e776d767a6532346a667163613066723476736771616e373473396d356e3667386a713970373939737838306c3834726a6434676b3733707079373374756a3678356337776774306d6a32366c32367463346e6867376401207a636173685f636c69656e745f6261636b656e643a6f75747075745f696e666f01006a2fd04085abe5770e8a05808cdeaa34fbf31b72d5924895e98852a58079efd7d18bc4110f2d9c306eb62da92ff6a1a2fb7a6d8450e255d6de445095b5c3735b91239cf9b46f6f5c3817ca1582d023a5d8d56488a03a399f892f773d7903c098c40413f59bdeeb550c04cb63ccbc24ce1802b21b5bd45bd598cd7ea88022af9bebd5dd79a02746cd15ced9a2c3ab8202ba5a556950df3c989cd8cd08e8ef6af5af1e23c5662a656ba687626c6f85d5686a6a13bf44e9e15f58fd4fa0d777adaa83fd8f996caa84f7ee2ed7227d524e9999bb9b66ef548e4ad70461fe91ddc1ec8ca85c905ade2ba5ed52f4b0712fbcd7081deeddf8f5cbac0d246af48d8a9a42b18dbb8dffd1343b994596aef39ba416bd26ab2d1fa31a087f877cdb69898bdf1a2f2889b123aa2b7cfe41d522ae8476a7784b3af1fa7b641abcba5eebf3a4614970d2ccfcd7ca89345b682e5e18a4d11b3dd0a1ab6473a4c257a5f90b628082743759e916358635bbd5861fb48442ba11e4121a18059f42c0e5343a5a96ad176ae757d80ceeb1c46e3ec4090b3aab3faf125d7b9d4d4b9ae155c25c4ba0f329cd684f2981d72afdaa578e9589cf68de1b67ed6c13407456472dc5f06a1ffc48ed0d705acea0bbec76e14a139a82d069dc786758a40c683a5a1cd56f53c3a55f4e496c06412b0725581df16d61a4932335aad6a6c476e2f49ba74209d08c66b5f2a82c5812c11906561dc3d0593db85df74f66532b776bb2598a329a7cd8d4ec5ceca254bad23a414313f88d8b9f820d3e067955e2f1fb892f3e3195139c70b352310725a0d42621d217c1f85a285c03f5d3eb0e21e737dee04d9e6bfb7c2c49b97a08b6dc596cbbf2c6a8ca20674dc8df24fabd77efeec9714028df7cdba57ffd0233dde072ef1caee68d0992c2ffc9d2c274c9947c1106e2afd4422c79fd3595986e0dbebf5049addc7044c3e19f1477e32c5c1d809df013734f67b4268b8d4dd60f82a991bc670d458ed8a15ea17e725cbe49456d7a9d7042b56f108e1d01bda64ee324658e86966a9c0ee69f80d9eafd05ad8a3c7301899cda334d3a46cd2b8c7ecbf291439e715cd7ca150d256224df8b11e48a6dd81296e5086661aef59b6f5ae9afb36b9eb576129e74723fdf288eb8fd0ea799f93a9a0ca04a332dabc69dfeed9ae16a48d6b9117a1a5a24568a330bc08b471bee0f39d9470fbfdbb48e6ce70f80a32854de5782d3e6ea4de11e83ffdd3b1e65509b5ac3884995d51368271dfe5d7b753a8e574689b3c543a397fb04f961201fd61757bd09b5007bbc080371a5d323dfb11a4603cb7ba65643d42e3d20963a0c670196ede6e4856c3ce9861555dc4fb24d7255fbcdbb753571b185a4fa98d4158f90030cef98fe33e19f38db5b01987501b2ebe623477cfd75a37f753c508dc4591e9935d69927dfef8292384fa43b069d016bcaa9180d7ace0cf1a250b3ad118c262be0fe8596de6c545417d15a9b81b10400000001207a636173685f636c69656e745f6261636b656e643a6f75747075745f696e666f1102cb8fe40969bd4362af62126f1f94e835d086030133e4557819b67a889571641d3171f02ae744fb3cdaaa3bb6851478bc33b90d6d01004abe8d0dbaedb476e8f2d662f43fd55633df258b17392175738e3326b4b0050000');
INSERT INTO "ext_wallet_finalized"(_rowid_,"operation","step","artifact","txid","bytes","digest") VALUES(1,X'c117e4c31165aa69ca741ac7389c4d28f3426fa1059071947f1ba3184e6edb33',0,'05d149a8193308c79dc8327915d4c124b6830805d9a9020deaf9174bfe37e7d8',X'bd3ff69681a89e714435f1c87fb5eba6a4c3d0a965f4e5e70209a85a0dc8a60b',X'0600008098b684d85b16a53700000000699c0000000110270000000000001976a9144c2e2bf28069045a8eb627c839ff2306b73bba3088ac0178d88a2d28e419bed54b0c0f01146f0390cd4d67069a462363c73addda3df0b9600a564e581e06ee484baa4ebdd2c921d9f47d0b308704a3711e0cb100090fdbb771333432e1ab571fb1ed171e13f2bba70822ce72c7043a850ce40cfcaa735c021502f5fafecf6efc500c5a283782369cf943450f7c7b592abbb85c430bb11726a047a006600f8da40dd210ff1e909686e956fc42c6c7e2a28359d66435f1740a3b2fe0ac5bca31db0ffb99ac5a6e1d587e3dd2f75561d50d1fa5bf75930defbadc01ef4abb92ae07ec1c327d7cad36bd66ba7be9655460dbb22ef6db6483fbf8c8b90cffb88dc7f6095294d67cf2e4ac05cf6d03478f8ba847e9a06d4054954b8164a1b00589b1a6c6b75a6128fd575de8e28cb171ac7af7d4d5c9e6386be341c91a396f7a7c5ae571536692f866651163c6a6f0fc3e3bfc09dc5dd0b2044c43a8112f5ec553071a438c37cb8da805454ad74e48b3bc08c01bd9ea9cb8aeb277daf4846b4f1f405e4707bb4ebfc1e19d8d039226b78fe206a152d81cb625226aef89d813590b27121fde36efee92ff38d0a5b67319b700073130c9bb2bf04799e0ab6e09149912941c04074d73dd28e150ae0ab6cd0db2200cd61994629841159f9c445a0868478b14f542cbe3a1cfb78ad8c7260d634cf32c578295737bd239a4a2ae761ffac1cf61cb50897b22cb4ea4a949341e8781d91fcf52e20335b8686c85deac86b1126970903e1702b4ae677ed1466916618b01d803359e0b8ab0f0a83bf9df68d13860c383004dc88ecf56cf1ff095435071eef8cf549cae3112708fb6dc0f877a7f2561b76a414d52e6bc76e73495d6754d71dc0a82ce1bb032a994b407a856af5fdb92d656672e4f688a30bad2e362b4f31ea1b4c994f5bf2d3898bf81c34bd0826313c71d8113ac88ce067648278086ff7a096d3bc72ab7a37cff0a9d6e7e60c16d69d37edbe42f6559e63a657967192172af931c420ae1f35a73ed3f46792a445e780f0f21c9ed0f80dabbf722a0bf0a8f83d7eca336652030a80d30c37f5acbc91e1cff43a6452625abf4a8cb89c44b816cea84d5772975254e9ec1401209fe7fcccda8b408767f0c0fb6b7c6674f9fbd4ea0ca658eb931cbbab8956d5c0d1d75bdd181f2f546ea14108d7ed9d1050719bbd713eea48232dbc15f08df9fce1422fe7411386e6ed2cef42359546a2fd04085abe5770e8a05808cdeaa34fbf31b72d5924895e98852a58079efd7d18bc4110f2d9c306eb62da92ff6a1a2fb7a6d8450e255d6de445095b5c3735b91239cf9b46f6f5c3817ca1582d023a5d8d56488a03a399f892f773d7903c09813f59bdeeb550c04cb63ccbc24ce1802b21b5bd45bd598cd7ea88022af9bebd5dd79a02746cd15ced9a2c3ab8202ba5a556950df3c989cd8cd08e8ef6af5af1e23c5662a656ba687626c6f85d5686a6a13bf44e9e15f58fd4fa0d777adaa83fd8f996caa84f7ee2ed7227d524e9999bb9b66ef548e4ad70461fe91ddc1ec8ca85c905ade2ba5ed52f4b0712fbcd7081deeddf8f5cbac0d246af48d8a9a42b18dbb8dffd1343b994596aef39ba416bd26ab2d1fa31a087f877cdb69898bdf1a2f2889b123aa2b7cfe41d522ae8476a7784b3af1fa7b641abcba5eebf3a4614970d2ccfcd7ca89345b682e5e18a4d11b3dd0a1ab6473a4c257a5f90b628082743759e916358635bbd5861fb48442ba11e4121a18059f42c0e5343a5a96ad176ae757d80ceeb1c46e3ec4090b3aab3faf125d7b9d4d4b9ae155c25c4ba0f329cd684f2981d72afdaa578e9589cf68de1b67ed6c13407456472dc5f06a1ffc48ed0d705acea0bbec76e14a139a82d069dc786758a40c683a5a1cd56f53c3a55f4e496c06412b0725581df16d61a4932335aad6a6c476e2f49ba74209d08c66b5f2a82c5812c11906561dc3d0593db85df74f66532b776bb2598a329a7cd8d4ec5ceca254bad23a414313f88d8b9f820d3e067955e2f1fb892f3e3195139c70b352310725a0d42621d217c1f85a285c03f5d3eb0e21e737dee04d9e6bfb7c2c49b97a08b6dc596cbbf2c6a8ca20674dc8df24fabd77efeec9714028df7cdba57ffd0233dde072ef1caee68d0992c2ffc9d2c274c9947c1106e2afd4422c79fd3595986e0dbebf49addc7044c3e19f1477e32c5c1d809df013734f67b4268b8d4dd60f82a991bc670d458ed8a15ea17e725cbe49456d7a9d7042b56f108e1d01bda64ee324658e86966a9c0ee69f80d9eafd05ad8a3c73a86100000000000033e4557819b67a889571641d3171f02ae744fb3cdaaa3bb6851478bc33b90d6da20baf55606e1d499abf6aa00aac2c494e5fdc407b72833333e9cc8a7f2e65a0de5cd053f95f351a6e54adc9488c4305a87e7761fde631b4c43e7842de5c352abfce177665c79fdcdfc0a9938523682fff7b07492f4e4f16a58c831d29d2c03709aff52f8622ddbc6005253a20d8295e9f8d66ac3d20f247a6a0999417376cc1f737e3e75326f53878ce91992ffcfb1c81fd1a006dfa797edf9b6d350d33a45e18ad3d89d27b3ffdbce68cf69e1997aee598c06922d2a26858db821eae4e057feebebe22cb4a4fc21807a5c4a7abe412d0038c23bdfeef922b2bc26b7f9f6f27164b098ea06df7c60e28cd18346b4fb66ca9e23c6118b3258975c9e1a1f67c079756555d15c6e016e104b9fe8ad0d41f06db6b3ce27e048cba94c09a4522b53323e657f6be69bebf70b27b8ae0b03e9c8de1d2ca97d2c9e0de80989a7e5a6f4c62f26966a3d3108304ddee2b33de9ee5c0f2ab17583ec66a6836745c2016832c0a615735e4029a951399d3e13e8c2d74981d2a31767f6fa77ff4740979431615507e08f4f4cddba35ef643e10801257bab96be53ba755804dd4bb49621e1689afc02d7997ef52ae85dd22d7d74149e03c29690424daeba81a807d39563e27d5f899cda334d3a46cd2b8c7ecbf291439e715cd7ca150d256224df8b11e48a6dd81296e5086661aef59b6f5ae9afb36b9eb576129e74723fdf288eb8fd0ea799f93a9a0ca04a332dabc69dfeed9ae16a48d6b9117a1a5a24568a330bc08b471bee0f39d9470fbfdbb48e6ce70f80a32854de5782d3e6ea4de11e83ffdd3b1e65509b5ac3884995d51368271dfe5d7b753a8e574689b3c543a397fb04f961201fd61757bd09b5007bbc080371a5d323dfb11a4603cb7ba65643d42e3d20963a0c67433d9104a359233fd00ddf8a72c72e2a15149b14283a7bf201bf594153a0a6e8443b4371f7e91176078faf1d53330dec4d3c996fc67d6d768014893c6156230d0000',X'dbc70413c850377c38dd7b2979a8ff1bb5e7bccde4fda17c7bd22bb1c4572209');
INSERT INTO "ext_wallet_submission_meta"(_rowid_,"id","identity","retry_epoch","position") VALUES(1,1,X'b38146629cfb1ad52f9421a6667788cd422b0b35afee01b50be42fd1349864a7',0,0);
INSERT INTO "ext_wallet_submission"(_rowid_,"operation","step","consent","max_attempts","min_interval","automatic_count","last_start","next_eligible","observation","observation_sequence","used_observation") VALUES(1,X'c117e4c31165aa69ca741ac7389c4d28f3426fa1059071947f1ba3184e6edb33',0,'{"at":1000,"binding":"ec844c7c22c54246f62037f487f65bbe13d36bd22a1c5a2f67071534dee4134d","epoch":0,"origin":"broadcast","routeBinding":"0101010101010101010101010101010101010101010101010101010101010101","version":1}',2,100,0,1000,1100,'{"inclusion":null,"observedAt":"2026-09-13T00:00:00.000Z","priorInclusion":null,"sourceId":"fixture","state":"notSeen","tip":{"hash":"0808080808080808080808080808080808080808080808080808080808080808","height":40000},"txid":"0ba6c80d5aa80902e7e5f465a9d0c3a4a6ebb57fc8f13544719ea88196f63fbd"}',1,1);
INSERT INTO "ext_wallet_attempts"(_rowid_,"sequence","attempt","operation","step","automatic","source","started","completed","outcome","diagnostic") VALUES(1,1,X'c4783c3116ac9b97b183140598fe5a397f5bfe6ae72909e4884be99de04b2d3d',X'c117e4c31165aa69ca741ac7389c4d28f3426fa1059071947f1ba3184e6edb33',0,0,'fixture',1000,NULL,'started',NULL);
DELETE FROM sqlite_sequence;
INSERT INTO sqlite_sequence(name,seq) VALUES('accounts',1);
INSERT INTO sqlite_sequence(name,seq) VALUES('ext_wallet_pczt_artifacts',2);
PRAGMA user_version=8;
COMMIT;
