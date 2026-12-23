"""Store news bodies as typed instead of entity-escaped.

Revision ID: 202612220005
Revises: 202612220004

The API stored ``news.content`` and ``news.content_en`` as the sanitizer
serialized them, so ``&``, ``>``, ``<`` and non-breaking spaces reached readers
as ``&amp;``, ``&gt;``, ``&lt;`` and ``&nbsp;``. This revision turns a reference
back into its character, once, only where an HTML parser reads the character
exactly like the reference: a ``<`` that could open a tag, comment or
declaration and an ``&`` that could start a reference stay escaped. Every row
therefore parses to the same document as before, and the current write path
accepts the result unchanged. A second run changes nothing.

Only the two body columns are written, in batches of 500 rows that commit
separately. The table has no update trigger, version or modification time and no
stored search vector; trigram indexes follow the update. The external search
index keeps the old text until ``search reindex`` runs.

News is under forced row-level security. The revision spans every tenant, so it
fails, instead of skipping rows, when the migration role is subject to the
policy.

Downgrade changes nothing: earlier releases read the unescaped text safely (it
is the same document) and escape it again when an article is next saved.
"""

from __future__ import annotations

import logging

from alembic import op

revision: str = "202612220005"
down_revision: str = "202612220004"
branch_labels = None
depends_on = None

# Static SQL: nothing is interpolated. The patterns are the ones of
# app/utils/sanitization.py, applied in the same order: references inside
# ``(...)`` are the HTML names that decode without a semicolon, and a capturing
# group is used because a non-capturing one would read as a bind parameter.
_CREATE_REPAIR = r"""CREATE OR REPLACE FUNCTION pg_temp.ue_repair_news_text(body text)
RETURNS text LANGUAGE sql IMMUTABLE AS $repair$
  SELECT regexp_replace(
    regexp_replace(
      regexp_replace(
        regexp_replace(
          body,
          '&lt;(?![A-Za-z!/?\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f\ufeff])',
          '<', 'g'),
        '&gt;', '>', 'g'),
      '&nbsp;', chr(160), 'g'),
    '&amp;(?!#[0-9]|#[xX][0-9A-Fa-f]|[A-Za-z][A-Za-z0-9]*;'
      '|[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f\ufeff]|('
      'yuml|yen|yacute|uuml|uml|ugrave|ucirc|uacute|times|thorn|'
      'szlig|sup3|sup2|sup1|shy|sect|reg|raquo|quot|pound|plusmn|'
      'para|ouml|otilde|oslash|ordm|ordf|ograve|ocirc|oacute|ntilde|'
      'not|nbsp|middot|micro|macr|lt|laquo|iuml|iquest|igrave|iexcl|'
      'icirc|iacute|gt|frac34|frac14|frac12|euml|eth|egrave|ecirc|'
      'eacute|divide|deg|curren|copy|cent|cedil|ccedil|brvbar|auml|'
      'atilde|aring|amp|agrave|aelig|acute|acirc|aacute|Yacute|Uuml|'
      'Ugrave|Ucirc|Uacute|THORN|REG|QUOT|Ouml|Otilde|Oslash|Ograve|'
      'Ocirc|Oacute|Ntilde|LT|Iuml|Igrave|Icirc|Iacute|GT|Euml|'
      'Egrave|Ecirc|Eacute|ETH|Ccedil|COPY|Auml|Atilde|Aring|Agrave|'
      'Acirc|Aacute|AMP|AElig))',
    '&', 'g')
$repair$"""

_REPAIR_ROWS = """DO $$
DECLARE
  batch uuid[];
  last_id uuid;
BEGIN
  IF pg_catalog.row_security_active('public.news')
     AND NOT pg_catalog.pg_has_role(current_user, 'ue_rls_bypass', 'MEMBER') THEN
    RAISE EXCEPTION 'news repair needs a role that row-level security does not filter';
  END IF;
  LOOP
    SELECT array_agg(pending.id ORDER BY pending.id) INTO batch
    FROM (
      SELECT item.id FROM public.news AS item
      WHERE (last_id IS NULL OR item.id > last_id)
        AND (item.content ~ '&(amp|lt|gt|nbsp);'
             OR item.content_en ~ '&(amp|lt|gt|nbsp);')
      ORDER BY item.id
      LIMIT 500
    ) AS pending;
    EXIT WHEN batch IS NULL;
    UPDATE public.news
    SET content = pg_temp.ue_repair_news_text(content),
        content_en = pg_temp.ue_repair_news_text(content_en)
    WHERE id = ANY (batch);
    last_id := batch[array_upper(batch, 1)];
    COMMIT;
  END LOOP;
END $$"""


def upgrade() -> None:
    with op.get_context().autocommit_block():
        # A statement outside a transaction has none to scope SET LOCAL to.
        op.execute("SET lock_timeout = '10s'")
        op.execute("SET statement_timeout = '15min'")
        try:
            op.execute(_CREATE_REPAIR)
            # The function is temporary: it goes with the migration's connection.
            op.execute(_REPAIR_ROWS)
        finally:
            op.execute("SET lock_timeout = DEFAULT")
            op.execute("SET statement_timeout = DEFAULT")


def downgrade() -> None:
    """Nothing to reverse: the stored documents are unchanged in meaning."""
    logging.getLogger("alembic.runtime.migration").info(
        "202612220005 downgrade: news bodies stay unescaped; no data changes."
    )
