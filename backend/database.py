from collections.abc import Iterator

from sqlalchemy import create_engine, inspect, text
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import DeclarativeBase, Session, sessionmaker

from backend.config import DATABASE_URL


# --- Database Session ---
class Base(DeclarativeBase):
    pass


engine = create_engine(DATABASE_URL, pool_pre_ping=True)
SessionLocal = sessionmaker(
    bind=engine,
    autocommit=False,
    autoflush=False,
)


# provide one database session per request
def get_db() -> Iterator[Session]:
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


# add phone storage to older database schemas
def ensure_user_phone_column() -> None:
    with engine.begin() as connection:
        inspector = inspect(connection)
        if not inspector.has_table("users"):
            return

        columns = {column["name"] for column in inspector.get_columns("users")}
        if "phone" not in columns:
            if connection.dialect.name == "postgresql":
                connection.execute(
                    text(
                        "ALTER TABLE users ADD COLUMN IF NOT EXISTS "
                        "phone VARCHAR(32)"
                    )
                )
            elif connection.dialect.name == "sqlite":
                try:
                    connection.execute(
                        text("ALTER TABLE users ADD COLUMN phone VARCHAR(32)")
                    )
                except OperationalError:
                    current_columns = {
                        column["name"]
                        for column in inspect(connection).get_columns("users")
                    }
                    if "phone" not in current_columns:
                        raise
            else:
                raise RuntimeError(
                    "Phone-column migration is not supported for this database."
                )

        connection.execute(
            text(
                "CREATE UNIQUE INDEX IF NOT EXISTS ix_users_phone "
                "ON users (phone)"
            )
        )


# add cancellation reason to older database schemas
def ensure_group_order_cancel_reason_column() -> None:
    with engine.begin() as connection:
        inspector = inspect(connection)
        if not inspector.has_table("group_order_sessions"):
            return

        columns = {
            column["name"]
            for column in inspector.get_columns("group_order_sessions")
        }
        if "cancel_reason" in columns:
            return

        if connection.dialect.name == "postgresql":
            connection.execute(
                text(
                    "ALTER TABLE group_order_sessions "
                    "ADD COLUMN IF NOT EXISTS cancel_reason TEXT"
                )
            )
        elif connection.dialect.name == "sqlite":
            connection.execute(
                text(
                    "ALTER TABLE group_order_sessions "
                    "ADD COLUMN cancel_reason TEXT"
                )
            )
        else:
            raise RuntimeError(
                "Group-order cancellation-reason migration is not supported "
                "for this database."
            )
# SQLAlchemy engine, session factory, and database compatibility migrations
