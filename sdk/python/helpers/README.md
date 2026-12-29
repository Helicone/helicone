# Helicone Helpers Python SDK

This is the Python SDK for Helicone Helpers. It provides convenient access to some of Helicone's features.

## Supported Features

- [Manual Logging](https://docs.helicone.ai/getting-started/integration-method/custom)
- [Prompt Management](https://docs.helicone.ai/features/advanced-usage/prompts) - Fetch and compile prompts with variable substitution

## Installation

```bash
pip install helicone-helpers openai
```

**Note:** The OpenAI Python SDK is required for prompt management features. The SDK will work without it but with limited type safety.

## Usage

### Manual Logging

Set `HELICONE_API_KEY` and `OPENAI_API_KEY` in your environment. The operation sends the request to OpenAI. After it returns, `log_request` sends the request body and the results you recorded to Helicone. Use non-sensitive inputs and keep API keys out of both bodies. The provider may charge for inference.

```python
import os

from helicone_helpers import HeliconeManualLogger
from helicone_helpers.manual_logger import HeliconeResultRecorder
from openai import OpenAI

logger = HeliconeManualLogger(api_key=os.environ["HELICONE_API_KEY"])
client = OpenAI()


def embed(recorder: HeliconeResultRecorder):
    response = client.embeddings.create(**recorder.request)
    recorder.append_results(response.model_dump(mode="json", exclude_none=True))
    return response


result = logger.log_request(
    request={"model": "text-embedding-3-small", "input": "A short sentence."},
    operation=embed,
    provider="openai",
)
print(result.usage.total_tokens)
```

#### Chat completions from an OpenAI-compatible endpoint

The client's `base_url` selects the inference endpoint. The logger's `provider` selects the log endpoint. Use `provider=None` to send a custom model log to `/custom/v1/log`, even when you use the OpenAI SDK.

This example uses [SparkRay's Chat Completions API](https://sparkray.ai/developers/openai-compatible). Set `SPARKRAY_API_KEY` and `HELICONE_API_KEY`. Choose a chat model available to your key. SparkRay bills this request in USD based on usage.

```python
import os

from helicone_helpers import HeliconeManualLogger
from helicone_helpers.manual_logger import HeliconeResultRecorder
from openai import OpenAI

logger = HeliconeManualLogger(api_key=os.environ["HELICONE_API_KEY"])
client = OpenAI(
    base_url="https://api.sparkray.ai/v1",
    api_key=os.environ["SPARKRAY_API_KEY"],
)


def chat(recorder: HeliconeResultRecorder):
    response = client.chat.completions.create(**recorder.request)
    recorder.append_results(response.model_dump(mode="json", exclude_none=True))
    return response


result = logger.log_request(
    request={
        "model": "deepseek/v4.1-flash/chat",
        "messages": [{"role": "user", "content": "Name a primary color."}],
    },
    operation=chat,
    provider=None,
)
print(result.choices[0].message.content)
```

You can also use `HeliconeManualLogger` for [VectorDB logging](https://docs.helicone.ai/integrations/vectordb/logger-sdk) and [tool logging](https://docs.helicone.ai/integrations/tools/logger-sdk).

### Direct Logging

Use `send_log` if you already have the response and the request times. Pass Unix timestamps in seconds for the start and end times.

```python
import os
import time

from helicone_helpers import HeliconeManualLogger
from helicone_helpers.manual_logger import LoggingOptions

logger = HeliconeManualLogger(api_key=os.environ["HELICONE_API_KEY"])

# Replace this local operation with your model call.
request = {"model": "local-example", "prompt": "Name a primary color."}
start_time = time.time()
response = "Blue"
end_time = time.time()

logger.send_log(
    provider=None,
    request=request,
    response=response,
    options=LoggingOptions(
        start_time=start_time,
        end_time=end_time,
        additional_headers={"Helicone-User-Id": "user-123"},
    ),
)
```

Note: The default logging endpoint is now `https://api.worker.helicone.ai`.

### Direct Stream Logging

For streaming responses, you can use the `send_log` method to manually track time to first token:

```python
import os
import time

from helicone_helpers import HeliconeManualLogger
from helicone_helpers.manual_logger import LoggingOptions
from openai import OpenAI

helicone_logger = HeliconeManualLogger(api_key=os.environ["HELICONE_API_KEY"])
client = OpenAI()

# Define your request
request_body = {
    "model": "gpt-4o-mini",
    "messages": [{"role": "user", "content": "Write a story about a robot"}],
    "stream": True,
    "stream_options": {
        "include_usage": True
    }
}

# Create the streaming response
stream = client.chat.completions.create(**request_body)

# Track time to first token
chunks = []
time_to_first_token_ms = None
start_time = time.time()

# Process the stream
for i, chunk in enumerate(stream):
    # Record time to first token on first chunk
    if i == 0 and not time_to_first_token_ms:
        time_to_first_token_ms = (time.time() - start_time) * 1000

    # Store chunks (you might want to process them differently)
    chunks.append(chunk.model_dump_json())

# Log the complete interaction with timing information
helicone_logger.send_log(
    provider="openai",
    request=request_body,
    response="\n".join(chunks),  # Join chunks or process as needed
    options=LoggingOptions(
        start_time=start_time,
        end_time=time.time(),
        additional_headers={"Helicone-User-Id": "user-123"},
        time_to_first_token_ms=time_to_first_token_ms
    )
)
```

Note: The default logging endpoint is now `https://api.worker.helicone.ai`.

### Prompt Management

The SDK provides powerful prompt management capabilities that allow you to store, version, and dynamically compile prompts with variable substitution.

```python
from helicone_helpers import HeliconePromptManager
import openai

# Initialize the prompt manager
prompt_manager = HeliconePromptManager(
    api_key="sk-helicone-..."  # Your Helicone API key
)

# Initialize OpenAI client
client = openai.OpenAI(api_key="sk-openai-...")

# Use a prompt with variable substitution
params = {
    "prompt_id": "your-prompt-id",
    "model": "gpt-4o-mini",
    "inputs": {
        "customer_name": "Alice Johnson",
        "product": "AI Gateway"
    },
    "messages": [
        {"role": "user", "content": "Follow up question..."}
    ]
}

# Get compiled prompt with validation
result = prompt_manager.get_prompt_body(params)

# Check for validation errors
if result["errors"]:
    for error in result["errors"]:
        print(f"Validation error - {error.variable}: expected {error.expected}, got {error.value}")

# Use compiled prompt with OpenAI
response = client.chat.completions.create(**result["body"])
```

#### Key Features

- **Variable Substitution**: Use `{{hc:name:type}}` syntax in your prompts
- **Prompt Partials**: Reference messages from other prompts using `{{hcp:prompt_id:index:environment}}`
- **Type Validation**: Automatic validation for `string`, `number`, and `boolean` types
- **Version Control**: Specify exact prompt versions or use production versions
- **Message Merging**: Runtime messages are appended to saved prompt messages
- **Parameter Override**: Runtime parameters take precedence over saved ones
- **Schema Variables**: Dynamic JSON schema generation for tools and response formats

#### Advanced Usage

```python
# Use specific prompt version
params = {
    "prompt_id": "your-prompt-id",
    "version_id": "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
    "model": "gpt-4o-mini",
    "inputs": {
        "user_tier": "premium",
        "max_tokens_allowed": 1000
    }
}

result = prompt_manager.get_prompt_body(params)

# Handle validation errors gracefully
if result["errors"]:
    print(f"Found {len(result['errors'])} validation errors")
    # Prompt still works with original values where substitution failed
    
compiled_prompt = result["body"]
response = client.chat.completions.create(**compiled_prompt)
```

#### Handling Prompt Partials

Prompt partials allow you to reuse messages from other prompts using the `{{hcp:prompt_id:index:environment}}` syntax. This is useful for maintaining a library of reusable prompt components.

**Note:** When using the Helicone AI Gateway, prompt partials are resolved automatically. When using the SDK directly, you must manually resolve them:

```python
from helicone_helpers import HeliconePromptManager
import openai

# Initialize
prompt_manager = HeliconePromptManager(api_key="sk-helicone-...")
client = openai.OpenAI(api_key="sk-openai-...")

# Step 1: Fetch the main prompt body
main_prompt_body = prompt_manager.pull_prompt_body({
    "prompt_id": "xyz789"
})

# Step 2: Extract all prompt partial references
prompt_partials = prompt_manager.extract_prompt_partials(main_prompt_body)

# Step 3: Fetch and resolve each prompt partial
prompt_partial_inputs = {}

for partial in prompt_partials:
    # Fetch the referenced prompt's body
    partial_body = prompt_manager.pull_prompt_body({
        "prompt_id": partial.prompt_id,
        "environment": partial.environment or "production"
    })

    # Extract the specific message content
    substitution_value = prompt_manager.get_prompt_partial_substitution_value(
        partial,
        partial_body
    )

    # Map the template tag to its resolved content
    prompt_partial_inputs[partial.raw] = substitution_value

# Step 4: Merge the prompt with inputs and resolved partials
result = prompt_manager.merge_prompt_body(
    {
        "prompt_id": "xyz789",
        "model": "gpt-4o-mini",
        "inputs": {
            "user_name": "Alice"
        }
    },
    main_prompt_body,
    prompt_partial_inputs  # Pass resolved partials
)

if result["errors"]:
    print("Validation errors:", result["errors"])

# Step 5: Use the compiled prompt
response = client.chat.completions.create(**result["body"])
```

**Prompt Partial Syntax:**
- `{{hcp:abc123:0}}` - Message 0 from prompt abc123 (production environment)
- `{{hcp:abc123:1:staging}}` - Message 1 from prompt abc123 (staging environment)
- `{{hcp:xyz789:2:development}}` - Message 2 from prompt xyz789 (development environment)

For more examples, see the [Python manual logger guide](https://docs.helicone.ai/getting-started/integration-method/manual-logger-python).
