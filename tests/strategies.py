from hypothesis import strategies as st

from app.schemas.users import UserCreate

# Strategy for Pydantic Models
user_create_strategy = st.builds(
    UserCreate,
    full_name=st.text(min_size=3),
    email=st.emails(),
    password=st.text(min_size=8, max_size=200),
)

# Strategy for Validator logic
email_strategy = st.emails()
