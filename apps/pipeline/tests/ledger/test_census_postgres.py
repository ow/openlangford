"""The census against the production tables: same answer as the fixture, and Postgres refuses any write."""
import psycopg2
import pytest

from ledger_pg import FIXTURE, production_database, seed, strip  # noqa: F401  (production_database is a fixture)
from pipeline.ledger.census import run_census
from pipeline.ledger.corpus import load_database, load_fixture, load_streets


def test_census_reads_the_production_schema_and_writes_nothing(production_database):
    fixture = load_fixture(FIXTURE)
    seed(production_database, fixture)
    corpus = load_database(production_database, 1)
    assert strip(run_census(corpus, load_streets(), today="2027-01-01")) == strip(run_census(fixture, load_streets(), today="2027-01-01"))
    assert all(s["id"] != 99990 for s in corpus["sections"])  # minutes only


def test_the_census_transaction_cannot_write(production_database, monkeypatch):
    seed(production_database, load_fixture(FIXTURE))
    from pipeline.ledger import corpus as corpus_module
    monkeypatch.setitem(corpus_module.QUERIES, "matters", "UPDATE matters SET status = 'Adopted' WHERE municipality_id = %(city)s RETURNING id")
    with pytest.raises(psycopg2.errors.ReadOnlySqlTransaction):
        load_database(production_database, 1)
    with production_database.cursor() as cursor:
        cursor.execute("SELECT status FROM matters WHERE id = 1017")
        assert cursor.fetchone()[0] == "Active"
    production_database.rollback()
